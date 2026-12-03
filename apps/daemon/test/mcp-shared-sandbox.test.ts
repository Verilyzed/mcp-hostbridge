import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { GUEST_NODE, GUEST_SCRIPT } from '@hostbridge/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseEnv, NodeProcessSpawner } from '../src/adapters/process-runner';
import { RelaySupervisor } from '../src/mcp/relay-supervisor';
import { type GitFixture, gitFixture } from './git-fixture';

/**
 * Two worktrees in one sandbox share one relay; each agent acts for the
 * worktree it works in (its cwd), with the real guest agent and relay.
 */
const guest = createRequire(import.meta.url).resolve('@hostbridge/guest/guest.js');
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

let f: GitFixture;
let supervisor: RelaySupervisor;
let socketOf: (machine: string) => string;
let socket: string;
let one: string;
let two: string;

async function until<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** An agent's MCP client, as if started by Claude in `cwd` inside the sandbox. */
async function agentIn(cwd: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [guest, 'mcp'],
    env: { ...baseEnv(), HB_SOCKET: socket, HB_CWD: cwd },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'agent', version: '1' });
  await client.connect(transport);
  return client;
}

const configOf = async (client: Client) => JSON.parse(((await client.callTool({ name: 'get_project_config', arguments: {} })) as { content: { text: string }[] }).content[0]?.text ?? '{}');

beforeAll(async () => {
  f = await gitFixture();
  // Every sandbox has its own home, so its own relay socket.
  socketOf = (machine) => join(f.root, `${machine}.sock`);
  f.ctx.provider.options.spawner = new NodeProcessSpawner();
  f.ctx.provider.options.mapSpawnArgv = (argv) => argv.map((a) => (a === GUEST_NODE ? process.execPath : a === GUEST_SCRIPT ? guest : a));
  f.ctx.provider.options.spawnEnv = (ref) => ({ ...baseEnv(), HB_SOCKET: socketOf(ref.id) });

  const make = async (branch: string, sandboxId?: string) => {
    const r = await f.ctx.uc.createWorktree(f.projectId, branch, undefined, 'isolated', sandboxId);
    if (!r.ok) throw new Error(r.error.message);
    await f.ctx.tasks.idle();
    return r.value.id;
  };
  one = await make('feature/one');
  const sandboxId = (await f.ctx.deps.worktrees.get(one))?.sandboxId ?? '';
  two = await make('feature/two', sandboxId);
  const sandbox = await f.ctx.deps.sandboxes.get(sandboxId);
  socket = socketOf(sandbox?.ref.id ?? '');
  supervisor = new RelaySupervisor(f.ctx.uc, f.ctx.events, quiet);
  await supervisor.start();
  await until(() => supervisor.statuses().find((s) => s.worktreeId === two && s.state === 'connected'));
});

afterAll(() => {
  supervisor?.stop();
  f?.ctx.cleanup();
});

describe('agents in a shared sandbox', () => {
  it('runs one relay for the sandbox and reports both worktrees on it', async () => {
    const mine = supervisor.statuses().filter((s) => s.worktreeId === one || s.worktreeId === two);
    expect(mine.map((s) => s.worktreeId).sort()).toEqual([one, two].sort());
    expect(new Set(mine.map((s) => s.relayPid)).size).toBe(1);
    expect(mine.every((s) => s.state === 'connected')).toBe(true);
  });

  it("acts for the worktree the agent works in, also from a subfolder", async () => {
    const a = await agentIn('/workspace/feature-one');
    const b = await agentIn('/workspace/feature-two/src/deep');
    expect((await configOf(a)).workspace).toBe('/workspace/feature-one');
    expect((await configOf(b)).workspace).toBe('/workspace/feature-two');
    const sessions = () => Object.fromEntries(supervisor.statuses().map((s) => [s.worktreeId, s.sessions]));
    expect(sessions()[one]).toBe(1);
    expect(sessions()[two]).toBe(1);
    await a.close();
    await b.close();
  });

  it('refuses an agent whose directory is in no worktree of the sandbox', async () => {
    const stray = agentIn('/workspace');
    await expect(stray).rejects.toThrow();
  });

  it('releases the relay when the last worktree goes, and keeps it while one is left', async () => {
    const discard = { deleteBranch: false, deleteRemoteBranch: false, discardChanges: true };
    expect((await f.ctx.uc.deleteWorktree(two, discard)).ok).toBe(true);
    await until(() => (supervisor.statuses().some((s) => s.worktreeId === two) ? undefined : true));
    expect(supervisor.statuses().find((s) => s.worktreeId === one)?.state).toBe('connected');
    expect((await f.ctx.uc.deleteWorktree(one, discard)).ok).toBe(true);
    await until(() => (supervisor.statuses().some((s) => s.worktreeId === one) ? undefined : true));
  });
});
