import type { AgentContext, AgentTarget, DomainEvent, EventBus, LineProcess, UseCases } from '@hostbridge/core';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyBaseLogger } from 'fastify';
import { RelayMux, type RelayConnectionTransport } from './relay-mux';

/** Asked by `hostbridge-claude` in the sandbox; answered only on that sandbox's channel. */
export const CLAUDE_CREDENTIAL_METHOD = 'hostbridge/claudeCredential';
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

/** One relay in one sandbox, shared by the worktrees in it. */
interface Channel {
  sandboxId: string;
  projectId: string;
  worktreeIds: string[];
  state: ChannelStatus['state'];
  lastError: string | null;
  since: string;
  relayPid: number | null;
  relay: LineProcess | null;
  mux: RelayMux | null;
  /** The MCP sessions, and the worktree each acts for. */
  servers: Map<Server, string>;
  retry: NodeJS.Timeout | null;
  attempts: number;
  wanted: boolean;
}

const BACKOFF_MS = [500, 2_000, 5_000, 10_000, 30_000];

/**
 * Keeps one relay running inside every sandbox with a ready worktree and serves an
 * MCP session for every connection Claude opens through it, acting for the worktree
 * the connection works in. Restarts relays with backoff.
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
    for (const t of await this.uc.listAgentTargets()) this.ensure(t);
  }

  stop(): void {
    this.#unsubscribe?.();
    for (const id of [...this.#channels.keys()]) this.release(id);
  }

  /** One entry per worktree; the worktrees of a sandbox share its relay. */
  statuses(): ChannelStatus[] {
    return [...this.#channels.values()].flatMap((c) =>
      c.worktreeIds.map((worktreeId) => ({
        worktreeId,
        projectId: c.projectId,
        state: c.state,
        sessions: [...c.servers.values()].filter((w) => w === worktreeId).length,
        lastError: c.lastError,
        since: c.since,
        relayPid: c.relayPid,
      })),
    );
  }

  ensure(target: AgentTarget): void {
    const existing = this.#channels.get(target.sandboxId);
    if (existing) {
      existing.wanted = true;
      existing.worktreeIds = target.worktreeIds;
      return;
    }
    const channel: Channel = {
      sandboxId: target.sandboxId,
      projectId: target.projectId,
      worktreeIds: target.worktreeIds,
      state: 'connecting',
      lastError: null,
      since: new Date().toISOString(),
      relayPid: null,
      relay: null,
      mux: null,
      servers: new Map(),
      retry: null,
      attempts: 0,
      wanted: true,
    };
    this.#channels.set(target.sandboxId, channel);
    void this.#connect(channel);
  }

  release(sandboxId: string): void {
    const c = this.#channels.get(sandboxId);
    if (!c) return;
    c.wanted = false;
    if (c.retry) clearTimeout(c.retry);
    c.relay?.kill();
    for (const s of c.servers.keys()) void s.close();
    this.#channels.delete(sandboxId);
  }

  async #connect(c: Channel): Promise<void> {
    c.retry = null;
    if (!c.wanted) return;
    c.state = 'connecting';
    c.since = new Date().toISOString();
    const opened = await this.uc.openAgentChannel(c.sandboxId);
    if (!opened.ok) {
      this.#scheduleRetry(c, opened.error.message);
      return;
    }
    const relay = opened.value;
    let stderr = '';
    relay.onStderr((t) => {
      stderr = (stderr + t).slice(-2000);
    });
    c.relay = relay;
    c.mux = new RelayMux(
      relay,
      (transport, cwd) => this.#route(c, transport, cwd),
      ({ pid }) => {
        c.attempts = 0;
        Object.assign(c, { state: 'connected', lastError: null, since: new Date().toISOString(), relayPid: pid });
        this.log.info({ sandboxId: c.sandboxId, worktrees: c.worktreeIds }, 'relay connected');
      },
    );
    relay.onExit((code) => {
      c.relay = null;
      c.mux = null;
      c.relayPid = null;
      for (const s of c.servers.keys()) void s.close();
      c.servers.clear();
      if (c.wanted) this.#scheduleRetry(c, `relay exited (${code ?? 'signal'})${stderr ? `: ${stderr.trim().split('\n').at(-1)}` : ''}`);
    });
  }

  /**
   * A connection is either one MCP session or one `hostbridge/claudeCredential`
   * request from `hostbridge-claude`; the first message decides. Which worktree it
   * acts for comes from where the client works (`cwd`, announced by the guest).
   */
  #route(c: Channel, transport: RelayConnectionTransport, cwd: string | null): void {
    const queued: JSONRPCMessage[] = [];
    let decided = false;
    transport.onmessage = (message) => {
      if (decided) {
        queued.push(message);
        return;
      }
      decided = true;
      const credential = 'method' in message && message.method === CLAUDE_CREDENTIAL_METHOD && 'id' in message;
      queued.push(message);
      // The login is the project's, the same in every worktree of it: any will do when the cwd names none.
      void this.uc
        .resolveAgentWorktree(c.sandboxId, cwd, credential)
        .then((ctx) => {
          if (!ctx) {
            this.log.warn({ sandboxId: c.sandboxId, cwd }, 'connection refused: its working directory is in no worktree of this sandbox');
            return transport.close();
          }
          if (credential) {
            const id = (message as { id: string | number }).id;
            return this.#answerCredential(transport, id, ctx);
          }
          return this.#serve(c, transport, ctx, queued);
        })
        .catch((e) => this.log.error({ err: e, sandboxId: c.sandboxId }, 'MCP session failed'));
    };
  }

  async #serve(c: Channel, transport: RelayConnectionTransport, ctx: AgentContext, queued: JSONRPCMessage[]): Promise<void> {
    // The installed palettes' hints go into the instructions the agent reads first.
    const hints = await this.uc.agentHints(ctx).catch(() => []);
    const server = createMcpServer(this.uc, ctx, hints);
    c.servers.set(server, ctx.worktreeId);
    transport.onclose = () => c.servers.delete(server);
    await server.connect(transport);
    for (const m of queued.splice(0)) transport.onmessage?.(m);
    this.log.info({ ...ctx, conn: transport.conn }, 'MCP session opened');
  }

  async #answerCredential(transport: RelayConnectionTransport, id: string | number, ctx: AgentContext): Promise<void> {
    try {
      const { credential, model } = await this.uc.claudeLaunchFor(ctx);
      await transport.send({ jsonrpc: '2.0', id, result: { credential, model } });
      if (credential) this.log.info({ ...ctx, kind: credential.kind, model }, 'Claude login handed to sandbox');
    } catch (e) {
      this.log.error({ err: e, ...ctx }, 'Claude login lookup failed');
      await transport.send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'The Claude login could not be read on the host' } });
    } finally {
      await transport.close();
    }
  }

  #scheduleRetry(c: Channel, error: string): void {
    if (!c.wanted) return;
    const delay = BACKOFF_MS[Math.min(c.attempts, BACKOFF_MS.length - 1)] ?? 30_000;
    c.attempts++;
    Object.assign(c, { state: 'retrying', lastError: error, since: new Date().toISOString() });
    if (c.attempts === 1 || c.attempts % 10 === 0) this.log.warn({ sandboxId: c.sandboxId, error }, 'relay not connected');
    c.retry = setTimeout(() => void this.#connect(c), delay);
    c.retry.unref();
  }

  /** A worktree became ready (or not): its sandbox's relay follows. */
  async #refresh(worktreeId: string): Promise<void> {
    // Only once the sandbox is bootstrapped; listAgentTargets checks that.
    const target = (await this.uc.listAgentTargets()).find((t) => t.worktreeIds.includes(worktreeId));
    if (target) {
      this.ensure(target);
      return;
    }
    for (const c of [...this.#channels.values()]) {
      if (!c.worktreeIds.includes(worktreeId)) continue;
      c.worktreeIds = c.worktreeIds.filter((id) => id !== worktreeId);
      for (const [server, id] of c.servers) {
        if (id === worktreeId) {
          void server.close();
          c.servers.delete(server);
        }
      }
      if (c.worktreeIds.length === 0) this.release(c.sandboxId);
    }
  }

  #onEvent(e: DomainEvent): void {
    if (e.type === 'WorktreeStateChanged') {
      void this.#refresh(e.worktreeId);
    } else if (e.type === 'SandboxStopped') {
      // Stopped on purpose: no retry loop; startSandbox brings the link back.
      this.release(e.sandboxId);
    } else if (e.type === 'ProjectConfigChanged') {
      for (const c of this.#channels.values()) {
        if (c.projectId !== e.projectId) continue;
        for (const s of c.servers.keys()) void s.sendToolListChanged().catch(() => {});
      }
    } else if (e.type === 'ProjectRemoved') {
      for (const c of [...this.#channels.values()]) if (c.projectId === e.projectId) this.release(c.sandboxId);
    }
  }
}
