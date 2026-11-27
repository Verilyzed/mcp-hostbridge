/**
 * Phase 4 "done when" check, with the daemon running (`pnpm dev`):
 *   - from inside a sandbox, the agent asks for a host command no palette offers
 *     (`request_command`); approved once, it runs on the host and is not kept;
 *   - a second request approved "always" runs, is saved to .hostbridge/project.json
 *     and shows up in list_commands; run_command then works without a new request;
 *   - a denied request returns the reason to the agent.
 * The sign-in button (Settings → Sign in with Claude subscription) is checked by hand.
 *
 *   pnpm phase4:check          # throwaway project in your home, removed afterwards
 *   pnpm phase4:check --keep   # keep it to look at the requests in the web UI
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type CommandRequest, GUEST_NODE, GUEST_SCRIPT, type ProjectView, type WorktreeLookup } from '@hostbridge/core';
import { loadConfig } from '../apps/daemon/src/config';

const run = promisify(execFile);
const keep = process.argv.includes('--keep');
const config = loadConfig();
let daemon: { port: number; token: string };
try {
  daemon = JSON.parse(readFileSync(join(config.home, 'daemon.json'), 'utf8'));
} catch {
  console.error('FAIL: the daemon is not running. Start it with `pnpm dev`.');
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
const step = (ok: boolean, text: string) => {
  console.log(`  ${ok ? '✓' : '✗'} ${text}`);
  if (!ok) throw new Error(text);
};

const tag = randomBytes(3).toString('hex');
const folder = join(homedir(), `hostbridge-phase4-${tag}`);
mkdirSync(folder);
writeFileSync(join(folder, 'README.md'), `phase 4 check ${tag}\n`);

let projectId: string | undefined;
let pass = false;
try {
  console.log(`HostBridge phase 4 check (daemon on port ${daemon.port})`);
  const added = await api<ProjectView>('POST', '/api/projects', { name: `phase4-${tag}`, hostPath: folder });
  projectId = added.id;
  let project = added;
  for (let i = 0; i < 1200 && project.worktrees[0]?.state === 'creating'; i++) {
    if (i % 30 === 0) console.log('    waiting for the sandbox…');
    await sleep(1000);
    project = await api<ProjectView>('GET', `/api/projects/${projectId}`);
  }
  const wt = project.worktrees[0];
  step(wt?.state === 'ready', `sandbox ready: ${wt?.lastError ?? wt?.sandbox?.ref.name}`);
  for (let i = 0; i < 60; i++) {
    const channels = await api<{ worktreeId: string; state: string }[]>('GET', '/api/channels');
    if (channels.some((c) => c.worktreeId === wt?.id && c.state === 'connected')) break;
    await sleep(1000);
  }
  const lookup = await api<WorktreeLookup>('GET', `/api/lookup?path=${encodeURIComponent(folder)}`);
  const prefix = (lookup.claudeArgv ?? []).slice(0, -1);
  step(prefix.length > 0, 'sandbox terminal command found');

  /** Calls one MCP tool from inside the sandbox, like Claude would. */
  const agent = (tool: string, args: unknown) =>
    run(prefix[0] as string, [...prefix.slice(1), GUEST_NODE, GUEST_SCRIPT, 'call', tool, JSON.stringify(args)], { timeout: 300_000 })
      .then((r) => r.stdout)
      .catch((e: { stdout?: string; message: string }) => e.stdout || e.message)
      .then((out) => {
        try {
          return JSON.parse(JSON.parse(out).content[0].text);
        } catch {
          try {
            return { error: JSON.parse(out).content[0].text as string };
          } catch {
            return { error: out };
          }
        }
      });
  const nextRequest = async (id: string) => {
    for (let i = 0; i < 60; i++) {
      const found = (await api<CommandRequest[]>('GET', '/api/requests')).find((r) => r.proposed.id === id);
      if (found) return found;
      await sleep(500);
    }
    throw new Error(`request ${id} did not reach the UI`);
  };

  // 1. Approve once
  const once = agent('request_command', {
    id: 'host_arch',
    description: 'Print the host CPU architecture',
    reason: 'phase 4 check: run once',
    exec: ['uname', '-m'],
  });
  const r1 = await nextRequest('host_arch');
  step(r1.preview.join(' ') === 'uname -m', `request shows up for review: ${r1.preview.join(' ')} (${r1.risks.length} risk hints)`);
  await api('POST', `/api/requests/${r1.id}`, { decision: 'once' });
  const o1 = await once;
  step(o1.exitCode === 0 && /arm64|x86_64/.test(o1.stdout ?? ''), `approved once, it ran on the host: ${(o1.stdout ?? o1.error ?? '').trim()}`);
  const listed1 = await agent('list_commands', {});
  step(Array.isArray(listed1) && !listed1.some((c: { id: string }) => c.id === 'host_arch'), 'not kept after "once"');

  // 2. Approve always
  const always = agent('request_command', {
    id: 'host_kernel',
    description: 'Print the host kernel release',
    reason: 'phase 4 check: keep it',
    exec: ['uname', '-r'],
  });
  const r2 = await nextRequest('host_kernel');
  await api('POST', `/api/requests/${r2.id}`, { decision: 'always', approval: 'auto' });
  const o2 = await always;
  step(o2.exitCode === 0 && o2.savedAsProjectCommand === true, `approved always, it ran: ${(o2.stdout ?? o2.error ?? '').trim()}`);
  const saved = JSON.parse(readFileSync(join(folder, '.hostbridge', 'project.json'), 'utf8'));
  step(saved.commands?.some((c: { id: string }) => c.id === 'host_kernel'), 'saved to .hostbridge/project.json');
  const listed2 = await agent('list_commands', {});
  step(Array.isArray(listed2) && listed2.some((c: { id: string }) => c.id === 'host_kernel'), 'listed for the agent');
  const again = await agent('run_command', { command: 'host_kernel' });
  step(again.exitCode === 0, 'run_command uses it without a new request');

  // 3. Deny
  const denied = agent('request_command', {
    id: 'host_whoami',
    description: 'Print the host user',
    reason: 'phase 4 check: deny',
    exec: ['whoami'],
  });
  const r3 = await nextRequest('host_whoami');
  await api('POST', `/api/requests/${r3.id}`, { decision: 'deny', reason: 'not needed' });
  const d3 = await denied;
  step(typeof d3.error === 'string' && d3.error.includes('not needed'), `denial reaches the agent: ${String(d3.error).split('\n')[0]}`);

  pass = true;
  console.log('\nPASS: the agent proposed host commands, and they ran once, were kept, or were denied');
  console.log(
    '\nBy hand: Settings → "Sign in with Claude subscription" (needs claude on this Mac). The browser opens; after the sign-in the page says "Signed in".',
  );
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (projectId && !keep) {
    await api('DELETE', `/api/projects/${projectId}`).then(
      () => console.log('Cleaned up.'),
      (e) => console.log(`Cleanup failed: ${(e as Error).message}`),
    );
  }
  if (!keep) rmSync(folder, { recursive: true, force: true });
}
process.exit(pass ? 0 : 1);
