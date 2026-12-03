/**
 * Phase 1 "done when" check: Claude (the agent in the sandbox) runs a host command.
 *
 * Needs the daemon running on the Mac (`pnpm dev`). Uses its API to add a
 * project, waits for the sandbox to be created, proven isolated and
 * bootstrapped, installs the `diagnostics` palette, and then, from INSIDE the
 * sandbox, calls the hostbridge MCP server the same way Claude Code does.
 *
 *   pnpm phase1:check             # throwaway folder in your home, removed afterwards
 *   pnpm phase1:check --keep      # keep project and sandbox to try Claude yourself
 *   pnpm phase1:check --claude    # also ask Claude itself (needs `claude` logged in inside the sandbox)
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GUEST_NODE, GUEST_SCRIPT, type ProjectView } from '@hostbridge/core';
import { loadConfig } from '../apps/daemon/src/config';

const run = promisify(execFile);
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const askClaude = args.includes('--claude');
const config = loadConfig();

let daemon: { port: number; token: string };
try {
  daemon = JSON.parse(readFileSync(join(config.home, 'daemon.json'), 'utf8'));
} catch {
  console.error('FAIL: the daemon is not running. Start it with `pnpm dev` (or `pnpm start --filter @hostbridge/daemon`).');
  process.exit(1);
}

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? undefined : await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${(data as { detail?: string })?.detail ?? res.status}`);
  return data as T;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (ok: boolean, text: string) => console.log(`  ${ok ? '✓' : '✗'} ${text}`);

const tag = randomBytes(3).toString('hex');
const folder = join(homedir(), `hostbridge-phase1-${tag}`);
mkdirSync(folder);
writeFileSync(join(folder, 'README.md'), `HostBridge phase 1 check ${tag}\n`);

let projectId: string | undefined;
let pass = false;
try {
  console.log(`HostBridge phase 1 check (daemon on port ${daemon.port})`);
  const provider = await api<{ id: string; available: boolean }>('GET', '/api/provider');
  if (!provider.available) throw new Error(`provider ${provider.id} is not running`);

  const added = await api<ProjectView>('POST', '/api/projects', { name: `phase1-${tag}`, hostPath: folder });
  projectId = added.id;
  console.log('  creating sandbox, proving isolation, installing Node + Claude Code (first time: a few minutes)…');

  let project = added;
  let lastSteps = '';
  for (let i = 0; i < 20 * 60; i++) {
    project = await api<ProjectView>('GET', `/api/projects/${projectId}`);
    const wt = project.worktrees[0];
    const steps = wt?.completedSteps.join(', ') ?? '';
    if (steps !== lastSteps) {
      console.log(`    done: ${steps || '-'}`);
      lastSteps = steps;
    }
    if (wt?.state !== 'creating') break;
    await sleep(1000);
  }
  const wt = project.worktrees[0];
  if (wt?.state !== 'ready' || !wt.sandbox) throw new Error(`sandbox is ${wt?.state}: ${wt?.lastError ?? 'no details'}`);
  step(true, `sandbox ${wt.sandbox.ref.name} ready, isolation proven, bootstrapped (user ${wt.sandbox.guestUser})`);

  await api('POST', `/api/projects/${projectId}/palettes`, { sourceId: 'hostbridge', id: 'diagnostics', version: '1.0.0' });
  step(true, 'installed palette diagnostics@1.0.0');

  for (let i = 0; i < 60; i++) {
    const channels = await api<{ worktreeId: string; state: string; lastError: string | null }[]>('GET', '/api/channels');
    const c = channels.find((x) => x.worktreeId === wt.id);
    if (c?.state === 'connected') break;
    if (i === 59) throw new Error(`agent link not connected: ${c?.lastError ?? 'no relay'}`);
    await sleep(1000);
  }
  step(true, 'agent link (relay) connected');

  const orb = (argv: string[], timeout = 120_000) =>
    run(config.orbctl, ['run', '--machine', wt.sandbox!.ref.id, '--user', wt.sandbox!.guestUser ?? 'root', ...argv], {
      timeout,
      maxBuffer: 4 * 1024 * 1024,
    });

  const mcpList = await orb(['claude', 'mcp', 'list']).catch((e) => ({ stdout: String(e.stdout ?? e.message), stderr: '' }));
  step(/hostbridge/.test(mcpList.stdout), `claude mcp list inside the sandbox shows hostbridge${/Connected|✓/.test(mcpList.stdout) ? ' (connected)' : ''}`);

  const called = await orb([GUEST_NODE, GUEST_SCRIPT, 'call', 'run_command', '{"command":"host_info"}']);
  const result = JSON.parse(JSON.parse(called.stdout).content[0].text) as { exitCode: number; stdout: string };
  const fromHost = result.exitCode === 0 && /Darwin/.test(result.stdout);
  step(fromHost, `MCP run_command host_info from inside the sandbox returned the host's uname: ${result.stdout.trim()}`);

  const runs = await api<{ commandId: string; decision: string; status: string }[]>('GET', `/api/projects/${projectId}/runs`);
  step(runs[0]?.commandId === 'host_info' && runs[0].status === 'finished', 'run is in the audit log');

  if (askClaude) {
    console.log('  asking Claude (needs a logged-in claude in the sandbox)…');
    const claude = await orb(
      [
        'claude',
        '-p',
        'Use the hostbridge MCP server: call run_command with command host_info and reply with only its stdout.',
        '--allowedTools',
        'mcp__hostbridge__run_command,mcp__hostbridge__list_commands',
      ],
      300_000,
    ).catch((e) => ({ stdout: String(e.stdout ?? ''), stderr: String(e.stderr ?? e.message) }));
    step(/Darwin/.test(claude.stdout), `Claude answered: ${(claude.stdout || claude.stderr).trim().slice(0, 300)}`);
  }

  pass = fromHost;
  console.log(`\n${pass ? 'PASS' : 'FAIL'}: an agent in the sandbox ${pass ? 'ran' : 'could not run'} a host command through HostBridge`);
  if (pass && keep) console.log(`\nTry Claude yourself: orb -m ${wt.sandbox.ref.name} -w /workspace claude`);
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (projectId && !keep) {
    await api('DELETE', `/api/projects/${projectId}`).then(
      () => console.log('Cleaned up: project and sandbox removed.'),
      (e) => console.log(`Cleanup failed: ${(e as Error).message}`),
    );
  }
  if (!keep) rmSync(folder, { recursive: true, force: true });
}
process.exit(pass ? 0 : 1);
