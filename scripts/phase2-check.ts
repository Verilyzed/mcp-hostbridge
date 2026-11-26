/**
 * Phase 2 "done when" check, with the daemon running (`pnpm dev`):
 *   - a ticket's worktree + sandbox is created from a branch name in one call, and
 *     removed (sandbox, worktree, folder, branch) in one call;
 *   - the editor lookup finds the worktree and the "Open Claude" command works.
 * Opening Claude from the VS Code extension itself is the manual last step (printed at the end).
 *
 *   pnpm phase2:check          # throwaway git repo in your home, removed afterwards
 *   pnpm phase2:check --keep   # keep the project to try the VS Code extension on it
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ProjectView, WorktreeLookup } from '@hostbridge/core';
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
async function waitFor(projectId: string, pick: (p: ProjectView) => { state: string } | undefined, label: string) {
  for (let i = 0; i < 1200; i++) {
    const p = await api<ProjectView>('GET', `/api/projects/${projectId}`);
    const wt = pick(p);
    if (wt && wt.state !== 'creating') return p;
    if (i % 30 === 0) console.log(`    waiting for ${label}…`);
    await sleep(1000);
  }
  throw new Error(`${label} did not finish`);
}

const tag = randomBytes(3).toString('hex');
const repo = join(homedir(), `hostbridge-phase2-${tag}`);
const branch = `ticket/HB-${tag}`;
mkdirSync(repo);
writeFileSync(join(repo, 'README.md'), `phase 2 check ${tag}\n`);
const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'core.hooksPath=/dev/null', ...a], { encoding: 'utf8' });
git('init', '-q', '-b', 'main');
git('add', '.');
git('-c', 'user.email=check@hostbridge.local', '-c', 'user.name=HostBridge check', 'commit', '-qm', 'init');

let projectId: string | undefined;
let pass = false;
try {
  console.log(`HostBridge phase 2 check (daemon on port ${daemon.port})`);
  const added = await api<ProjectView>('POST', '/api/projects', { name: `phase2-${tag}`, hostPath: repo });
  projectId = added.id;
  let project = await waitFor(projectId, (p) => p.worktrees.find((w) => w.isDefault), 'the main sandbox');
  step(project.worktrees[0]?.state === 'ready', 'main folder sandbox ready');

  // One click: worktree + sandbox from a branch name
  const wt = await api<{ id: string; hostPath: string }>('POST', `/api/projects/${projectId}/worktrees`, { branch });
  project = await waitFor(projectId, (p) => p.worktrees.find((w) => w.id === wt.id), `worktree ${branch}`);
  const view = project.worktrees.find((w) => w.id === wt.id);
  step(view?.state === 'ready', `worktree ${branch} ready: ${view?.lastError ?? view?.hostPath}`);
  step(view?.sandbox?.isolation?.ok === true, `its sandbox sees only /workspace and ${view?.gitCommonDir}`);

  // The editor's view of the folder, and the command the extension runs
  const lookup = await api<WorktreeLookup>('GET', `/api/lookup?path=${encodeURIComponent(wt.hostPath)}`);
  step(lookup.worktree.id === wt.id && !!lookup.claudeArgv, `editor lookup finds it: ${lookup.claudeArgv?.join(' ')}`);
  const argv = [...(lookup.claudeArgv ?? []).slice(0, -1), 'claude', '--version'];
  const claude = await run(argv[0] as string, argv.slice(1), { timeout: 60_000 }).catch((e) => ({ stdout: '', stderr: String(e.message) }));
  step(/\d+\.\d+/.test(claude.stdout), `the extension's terminal command starts Claude in the sandbox (${claude.stdout.trim() || claude.stderr.trim()})`);
  const status = await run(argv[0] as string, [...argv.slice(1, -2), 'git', 'status', '--short', '--branch'], { timeout: 60_000 }).catch(
    (e) => ({ stdout: '', stderr: String(e.message) }),
  );
  step(status.stdout.includes(branch), `git works inside the worktree sandbox (${status.stdout.split('\n')[0] || status.stderr.trim()})`);

  // One click: remove everything
  await api('POST', `/api/worktrees/${wt.id}/delete`, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: false });
  project = await api<ProjectView>('GET', `/api/projects/${projectId}`);
  step(!project.worktrees.some((w) => w.id === wt.id), 'worktree record removed');
  step(!existsSync(wt.hostPath), 'worktree folder removed');
  step(git('branch', '--list', branch).trim() === '', `branch ${branch} deleted`);
  const machines = await run(config.orbctl, ['list', '--format', 'json']).then((r) => r.stdout);
  step(!machines.includes(view?.sandbox?.ref.id ?? '~'), `sandbox ${view?.sandbox?.ref.name} deleted`);

  pass = true;
  console.log('\nPASS: a ticket worktree was created and removed in one call each');
  console.log(
    `\nLast step by hand (Claude opens from the IDE):\n  1. pnpm --filter hostbridge-vscode package && code --install-extension apps/vscode/hostbridge.vsix\n  2. ${keep ? `code ${repo}` : 'pnpm phase2:check --keep, then open the printed folder in VS Code'}\n  3. Click the sandbox name in the status bar (or run "HostBridge: Open Claude in Sandbox").`,
  );
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (projectId && !keep) {
    const left = await api<ProjectView>('GET', `/api/projects/${projectId}`).catch(() => null);
    for (const w of left?.worktrees.filter((x) => !x.isDefault) ?? []) {
      await api('POST', `/api/worktrees/${w.id}/delete`, { deleteBranch: true, deleteRemoteBranch: false, discardChanges: true }).catch(() => {});
    }
    await api('DELETE', `/api/projects/${projectId}`).then(
      () => console.log('Cleaned up.'),
      (e) => console.log(`Cleanup failed: ${(e as Error).message}`),
    );
  }
  if (!keep) {
    rmSync(repo, { recursive: true, force: true });
    rmSync(`${repo}.worktrees`, { recursive: true, force: true });
  }
}
process.exit(pass ? 0 : 1);
