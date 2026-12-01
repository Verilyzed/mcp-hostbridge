/**
 * Phase 6 "done when" check, with the daemon running (`pnpm dev`) and OrbStack:
 *   - an isolated worktree gets a sandbox with its own clone and no host mount;
 *   - the sandbox holds no git credentials and no SSH agent; a plain `git push` explains itself;
 *   - the "agent" commits in the sandbox and pushes with the git_push MCP tool after approval;
 *   - the branch arrives on the remote with the commit made in the sandbox.
 *
 * Pushing needs a real remote: pass a scratch repository you can push to (with at
 * least one commit). The check pushes one throwaway branch and deletes it again.
 *
 *   pnpm phase6:check --remote git@github.com:you/scratch.git
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ApprovalRequest, ProjectView, WorktreeLookup } from '@hostbridge/core';
import { loadConfig } from '../apps/daemon/src/config';

const run = promisify(execFile);
const remoteAt = process.argv.indexOf('--remote');
const remote = remoteAt > 0 ? process.argv[remoteAt + 1] : undefined;
if (!remote) {
  console.error('Usage: pnpm phase6:check --remote <https or ssh URL of a scratch repository you can push to>');
  process.exit(2);
}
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
async function waitFor(projectId: string, id: (p: ProjectView) => string | undefined, label: string) {
  for (let i = 0; i < 1200; i++) {
    const p = await api<ProjectView>('GET', `/api/projects/${projectId}`);
    const wt = p.worktrees.find((w) => w.id === id(p));
    if (wt && wt.state !== 'creating') return wt;
    if (i % 30 === 0) console.log(`    waiting for ${label}…`);
    await sleep(1000);
  }
  throw new Error(`${label} did not finish`);
}

const tag = randomBytes(3).toString('hex');
const repo = join(homedir(), `hostbridge-phase6-${tag}`);
const branch = `hostbridge-phase6-${tag}`;
execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '-q', remote, repo], { stdio: 'inherit' });

let projectId: string | undefined;
let worktreeId: string | undefined;
let pass = false;
try {
  console.log(`HostBridge phase 6 check (daemon on port ${daemon.port}, remote ${remote})`);
  const added = await api<ProjectView>('POST', '/api/projects', { name: `phase6-${tag}`, hostPath: repo });
  projectId = added.id;
  const main = await waitFor(projectId, (p) => p.worktrees.find((w) => w.isDefault)?.id, 'the main sandbox');
  step(main.state === 'ready', 'main folder sandbox ready');

  const wt = await api<{ id: string }>('POST', `/api/projects/${projectId}/worktrees`, { branch, mode: 'isolated' });
  worktreeId = wt.id;
  const view = await waitFor(projectId, () => wt.id, `isolated worktree ${branch}`);
  step(view.state === 'ready', `isolated worktree ready ${view.lastError ? `(${view.lastError})` : ''}`);
  step(view.mode === 'isolated' && view.hostPath === null, 'no folder on this Mac');
  step(view.sandbox?.isolation?.ok === true && view.sandbox.isolation.hostMounts.length === 0, 'isolation proven: no host folder is mounted');

  const terminal = await api<WorktreeLookup>('GET', `/api/worktrees/${wt.id}/terminal`);
  const prefix = (terminal.claudeArgv ?? []).slice(0, -1);
  step(prefix.length > 0, `terminal command: ${terminal.claudeArgv?.join(' ')}`);
  const inSandbox = async (script: string) =>
    run(prefix[0] as string, [...prefix.slice(1), 'sh', '-c', script], { timeout: 120_000 }).then(
      (r) => ({ code: 0, out: `${r.stdout}${r.stderr}`.trim() }),
      (e) => ({ code: (e as { code?: number }).code ?? 1, out: `${(e as { stdout?: string }).stdout ?? ''}${(e as { stderr?: string }).stderr ?? ''}`.trim() }),
    );

  const head = await inSandbox('git symbolic-ref --short HEAD');
  step(head.out === branch, `the clone in /workspace is on ${head.out}`);
  const secrets = await inSandbox(
    'git config --show-origin --get-regexp "credential|insteadof|sshcommand|askpass" ; ls ~/.git-credentials 2>/dev/null; [ -n "${SSH_AUTH_SOCK:-}" ] && echo "SSH_AUTH_SOCK=$SSH_AUTH_SOCK"; true',
  );
  step(secrets.out === '', `no git credentials, credential helpers or SSH agent in the sandbox${secrets.out ? `: ${secrets.out}` : ''}`);
  const plainPush = await inSandbox('git push origin HEAD 2>&1');
  step(plainPush.code !== 0 && plainPush.out.includes('git_push'), 'a plain `git push` fails and points to git_push');

  const commit = await inSandbox('git commit -q --allow-empty -m "phase 6 check" && git log -1 --format="%H %an"');
  const [sha, ...author] = commit.out.split(' ');
  step(commit.code === 0 && /^[0-9a-f]{40}$/.test(sha ?? ''), `"agent" committed ${sha?.slice(0, 10)} as ${author.join(' ')}`);

  // The agent's push over MCP waits for the user; approve it like the web UI does.
  const pushing = inSandbox('/opt/hostbridge/node/bin/node /opt/hostbridge/guest.js call git_push');
  let approval: ApprovalRequest | undefined;
  for (let i = 0; i < 60 && !approval; i++) {
    approval = (await api<ApprovalRequest[]>('GET', '/api/approvals')).find((a) => a.worktreeId === wt.id && a.commandId === 'git_push');
    if (!approval) await sleep(1000);
  }
  step(!!approval, `git_push waits for approval: ${approval?.argv.join(' ')}`);
  await api('POST', `/api/approvals/${approval?.id}`, { approve: true });
  const pushed = await pushing;
  step(pushed.code === 0, `git_push returned: ${pushed.out.split('\n').slice(-3).join(' ')}`);

  const onRemote = execFileSync('git', ['ls-remote', remote, `refs/heads/${branch}`], { encoding: 'utf8' }).split('\t')[0];
  step(onRemote === sha, `origin/${branch} is the sandbox's commit (${onRemote?.slice(0, 10)})`);
  const tracking = await inSandbox(`git rev-parse --abbrev-ref ${branch}@{upstream}`);
  step(tracking.out === `origin/${branch}`, `the sandbox now tracks ${tracking.out}`);

  pass = true;
  console.log('\nPASS: an isolated sandbox committed and pushed through HostBridge without any git credentials');
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (worktreeId) {
    await api('POST', `/api/worktrees/${worktreeId}/delete`, { deleteBranch: false, deleteRemoteBranch: true, discardChanges: true }).catch((e) =>
      console.log(`Cleanup of the worktree failed: ${(e as Error).message}; delete branch ${branch} on the remote by hand`),
    );
  }
  if (projectId) {
    await api('DELETE', `/api/projects/${projectId}`).then(
      () => console.log('Cleaned up.'),
      (e) => console.log(`Cleanup failed: ${(e as Error).message}`),
    );
  }
  rmSync(repo, { recursive: true, force: true });
}
process.exit(pass ? 0 : 1);
