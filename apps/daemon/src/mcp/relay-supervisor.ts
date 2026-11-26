import type { DomainEvent, EventBus, LineProcess, UseCases } from '@hostbridge/core';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { FastifyBaseLogger } from 'fastify';
import { RelayMux } from './relay-mux';
import { createMcpServer } from './server';

export interface ChannelStatus {
  worktreeId: string;
  projectId: string;
  state: 'connecting' | 'connected' | 'retrying';
  sessions: number;
  lastError: string | null;
  since: string;
  /** Process id of the relay inside the sandbox. */
  relayPid: number | null;
}

interface Channel {
  status: ChannelStatus;
  relay: LineProcess | null;
  mux: RelayMux | null;
  servers: Set<Server>;
  retry: NodeJS.Timeout | null;
  attempts: number;
  wanted: boolean;
}

const BACKOFF_MS = [500, 2_000, 5_000, 10_000, 30_000];

/**
 * Keeps one relay running inside every ready sandbox and serves an MCP session
 * for every connection Claude opens through it. Restarts relays with backoff.
 */
export class RelaySupervisor {
  readonly #channels = new Map<string, Channel>();
  #unsubscribe: (() => void) | null = null;

  constructor(
    private readonly uc: UseCases,
    private readonly events: EventBus,
    private readonly log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>,
  ) {}

  async start(): Promise<void> {
    this.#unsubscribe = this.events.subscribe((e) => this.#onEvent(e));
    for (const t of await this.uc.listAgentTargets()) this.ensure(t.worktreeId, t.projectId);
  }

  stop(): void {
    this.#unsubscribe?.();
    for (const id of [...this.#channels.keys()]) this.release(id);
  }

  statuses(): ChannelStatus[] {
    return [...this.#channels.values()].map((c) => ({ ...c.status, sessions: c.mux?.connections ?? 0 }));
  }

  ensure(worktreeId: string, projectId: string): void {
    const existing = this.#channels.get(worktreeId);
    if (existing) {
      existing.wanted = true;
      return;
    }
    const channel: Channel = {
      status: { worktreeId, projectId, state: 'connecting', sessions: 0, lastError: null, since: new Date().toISOString(), relayPid: null },
      relay: null,
      mux: null,
      servers: new Set(),
      retry: null,
      attempts: 0,
      wanted: true,
    };
    this.#channels.set(worktreeId, channel);
    void this.#connect(channel);
  }

  release(worktreeId: string): void {
    const c = this.#channels.get(worktreeId);
    if (!c) return;
    c.wanted = false;
    if (c.retry) clearTimeout(c.retry);
    c.relay?.kill();
    for (const s of c.servers) void s.close();
    this.#channels.delete(worktreeId);
  }

  async #connect(c: Channel): Promise<void> {
    c.retry = null;
    if (!c.wanted) return;
    c.status = { ...c.status, state: 'connecting', since: new Date().toISOString() };
    const opened = await this.uc.openAgentChannel(c.status.worktreeId);
    if (!opened.ok) {
      this.#scheduleRetry(c, opened.error.message);
      return;
    }
    const relay = opened.value;
    const ctx = { projectId: c.status.projectId, worktreeId: c.status.worktreeId };
    let stderr = '';
    relay.onStderr((t) => {
      stderr = (stderr + t).slice(-2000);
    });
    c.relay = relay;
    c.mux = new RelayMux(
      relay,
      (transport) => {
        const server = createMcpServer(this.uc, ctx);
        c.servers.add(server);
        transport.onclose = () => c.servers.delete(server);
        server.connect(transport).catch((e) => this.log.error({ err: e, ...ctx }, 'MCP session failed'));
        this.log.info({ ...ctx, conn: transport.conn }, 'MCP session opened');
      },
      ({ pid }) => {
        c.attempts = 0;
        c.status = { ...c.status, state: 'connected', lastError: null, since: new Date().toISOString(), relayPid: pid };
        this.log.info(ctx, 'relay connected');
      },
    );
    relay.onExit((code) => {
      c.relay = null;
      c.mux = null;
      c.status = { ...c.status, relayPid: null };
      for (const s of c.servers) void s.close();
      c.servers.clear();
      if (c.wanted) this.#scheduleRetry(c, `relay exited (${code ?? 'signal'})${stderr ? `: ${stderr.trim().split('\n').at(-1)}` : ''}`);
    });
  }

  #scheduleRetry(c: Channel, error: string): void {
    if (!c.wanted) return;
    const delay = BACKOFF_MS[Math.min(c.attempts, BACKOFF_MS.length - 1)] ?? 30_000;
    c.attempts++;
    c.status = { ...c.status, state: 'retrying', lastError: error, since: new Date().toISOString() };
    if (c.attempts === 1 || c.attempts % 10 === 0) this.log.warn({ worktreeId: c.status.worktreeId, error }, 'relay not connected');
    c.retry = setTimeout(() => void this.#connect(c), delay);
    c.retry.unref();
  }

  #onEvent(e: DomainEvent): void {
    if (e.type === 'WorktreeStateChanged') {
      if (e.to === 'ready') {
        // Only once the sandbox is bootstrapped; listAgentTargets checks that.
        void this.uc.listAgentTargets().then((targets) => {
          if (targets.some((t) => t.worktreeId === e.worktreeId)) this.ensure(e.worktreeId, e.projectId);
        });
      } else this.release(e.worktreeId);
    } else if (e.type === 'ProjectConfigChanged') {
      for (const c of this.#channels.values()) {
        if (c.status.projectId !== e.projectId) continue;
        for (const s of c.servers) void s.sendToolListChanged().catch(() => {});
      }
    } else if (e.type === 'ProjectRemoved') {
      for (const c of [...this.#channels.values()]) if (c.status.projectId === e.projectId) this.release(c.status.worktreeId);
    }
  }
}
