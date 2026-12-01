/**
 * Phase 7 "done when" check, with the daemon running (`pnpm dev`), OrbStack, and
 * `gh auth login` done on this Mac:
 *   - VS Code over SSH: the daemon hands out the sandbox folder only after checking
 *     the Mac's ssh config, and an ssh session into the sandbox carries no agent;
 *   - the Git host feature pushes without asking once the project allows it;
 *   - the agent opens a draft pull request and reads it and its checks, with no
 *     GitHub credential in the sandbox.
 * Opening the window itself (and the credential-bridge prompt) is the manual last step.
 *
 * Needs a scratch GitHub repository you can push to (with at least one commit). The
 * check pushes one throwaway branch, opens a draft pull request, then closes it and
 * deletes the branch.
 *
 *   pnpm phase7:check --remote git@github.com:you/scratch.git
 */
import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ApprovalRequest, FeatureInfo, ProjectView, RemoteEditorTarget, WorktreeLookup } from '@hostbridge/core';
import { loadConfig } from '../apps/daemon/src/config';

const run = promisify(execFile);
const remoteAt = process.argv.indexOf('--remote');
const remote = remoteAt > 0 ? process.argv[remoteAt + 1] : undefined;
if (!remote) {
  console.error('Usage: pnpm phase7:check --remote <https or ssh URL of a scratch GitHub repository you can push to>');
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
const repo = join(homedir(), `hostbridge-phase7-${tag}`);
const branch = `hostbridge-phase7-${tag}`;
execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '-q', remote, repo], { stdio: 'inherit' });

let projectId: string | undefined;
let worktreeId: string | undefined;
let prNumber: number | undefined;
let pass = false;
try {
  console.log(`HostBridge phase 7 check (daemon on port ${daemon.port}, remote ${remote})`);
  const added = await api<ProjectView>('POST', '/api/projects', { name: `phase7-${tag}`, hostPath: repo });
  projectId = added.id;
  await waitFor(projectId, (p) => p.worktrees.find((w) => w.isDefault)?.id, 'the main sandbox');

  const features = await api<FeatureInfo[]>('GET', `/api/projects/${projectId}/features`);
  const prs = features.find((f) => f.id === 'pull-requests');
  step(prs?.health?.ok === true, `pull requests ready: ${prs?.health?.detail}`);
  await api('PUT', `/api/projects/${projectId}/features`, { enabled: {}, approvals: { git_push: 'auto', pr_create: 'auto', pr_comment: 'ask' } });
  step(true, 'project allows git_push and pr_create without asking');

  const wt = await api<{ id: string }>('POST', `/api/projects/${projectId}/worktrees`, { branch, mode: 'isolated' });
  worktreeId = wt.id;
  const view = await waitFor(projectId, () => wt.id, `isolated worktree ${branch}`);
  step(view.state === 'ready', `isolated worktree ready ${view.lastError ? `(${view.lastError})` : ''}`);

  // VS Code over SSH: what the web button and the extension get.
  const editor = await api<RemoteEditorTarget>('GET', `/api/worktrees/${wt.id}/remote-editor`);
  step(editor.folderUri === `vscode-remote://ssh-remote+${editor.sshHost}/workspace`, `VS Code target: ${editor.uri}`);
  const viaSsh = await run('ssh', ['-o', 'BatchMode=yes', editor.sshHost, 'echo "agent=${SSH_AUTH_SOCK:-none}"; ls -d /workspace/.git'], { timeout: 60_000 }).then(
    (r) => r.stdout.trim(),
    (e) => String((e as Error).message),
  );
  step(viaSsh.startsWith('agent=none') && viaSsh.includes('/workspace/.git'), `ssh into the sandbox carries no agent and sees the clone (${viaSsh.replace(/\n/g, ' ')})`);

  const terminal = await api<WorktreeLookup>('GET', `/api/worktrees/${wt.id}/terminal`);
  const prefix = (terminal.claudeArgv ?? []).slice(0, -1);
  const inSandbox = async (script: string) =>
    run(prefix[0] as string, [...prefix.slice(1), 'sh', '-c', script], { timeout: 180_000 }).then(
      (r) => ({ code: 0, out: `${r.stdout}${r.stderr}`.trim() }),
      (e) => ({ code: (e as { code?: number }).code ?? 1, out: `${(e as { stdout?: string }).stdout ?? ''}${(e as { stderr?: string }).stderr ?? ''}`.trim() }),
    );
  const call = (tool: string, args: unknown = {}) => inSandbox(`/opt/hostbridge/node/bin/node /opt/hostbridge/guest.js call ${tool} '${JSON.stringify(args)}'`);

  const commit = await inSandbox('git commit -q --allow-empty -m "phase 7 check" && git rev-parse HEAD');
  step(commit.code === 0, `"agent" committed ${commit.out.slice(0, 10)}`);
  const pushed = await call('git_push');
  step(pushed.code === 0 && (await api<ApprovalRequest[]>('GET', '/api/approvals')).length === 0, `git_push ran without asking: ${pushed.out.split('\n').slice(-1)[0]}`);

  const created = await call('pr_create', { title: `HostBridge phase 7 check ${tag}`, body: 'Opened by `pnpm phase7:check`; closed again automatically.', draft: true });
  prNumber = Number(/"number":\s*(\d+)/.exec(created.out)?.[1]) || undefined;
  step(created.code === 0 && !!prNumber, `pr_create opened draft #${prNumber}`);
  const viewed = await call('pr_view');
  step(viewed.code === 0 && viewed.out.includes('"draft": true'), 'pr_view reads it back as a draft');
  const checks = await call('pr_checks');
  step(checks.code === 0, `pr_checks answers (${checks.out.split('\n').slice(-1)[0]})`);
  const tokens = await inSandbox('env | grep -iE "gh_token|github_token" ; ls ~/.config/gh 2>/dev/null; true');
  step(tokens.out === '', `no GitHub token or gh login in the sandbox${tokens.out ? `: ${tokens.out}` : ''}`);

  const runs = await api<{ commandId: string; paletteId: string; decision: string }[]>('GET', `/api/projects/${projectId}/runs`);
  step(['git_push', 'pr_create', 'pr_view', 'pr_checks'].every((t) => runs.some((r) => r.commandId === t && r.paletteId.startsWith('feature:'))), 'every call is in the audit log');

  pass = true;
  console.log('\nPASS: host features pushed and opened a pull request for an isolated sandbox without any credential in it');
  console.log(`\nLast step by hand: open ${editor.uri} (or the VS Code button on the worktree card), accept the credential-bridge prompt, run \`echo $SSH_AUTH_SOCK\` in its terminal (expect nothing), close the window.`);
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (prNumber) {
    await run('gh', ['pr', 'close', String(prNumber), '--repo', remote, '--comment', 'Closed by pnpm phase7:check']).catch((e) =>
      console.log(`Could not close #${prNumber}: ${(e as Error).message}`),
    );
  }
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
