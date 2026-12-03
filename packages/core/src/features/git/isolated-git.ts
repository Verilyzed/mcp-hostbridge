import { errors, type DomainError } from '../../domain/errors';
import type { Project } from '../../domain/project';
import { err, ok, type Result } from '../../domain/result';
import { type ExecOpts, type GitState, type Sandbox, WORKSPACE_GUEST_PATH as WORKSPACE_ROOT } from '../../domain/sandbox';
import type { Worktree } from '../../domain/worktree';
import type { WorktreeInspection } from '../../ports/git';
import {
  type BranchStart,
  bundleOutArgv,
  fetchInArgv,
  isSyncedRef,
  parseSandboxGitStatus,
  prepareWorkspaceArgv,
  type RefUpdate,
  type SandboxGitStatus,
  seedArgv,
  seedWorktreeArgv,
  statusArgv,
} from '../../sandbox/guest-git';
import { hasOwnClone, SHARED_REPO_PATH } from '../../sandbox/workspace';
import type { CoreDeps } from '../../usecases/deps';
import { resolveBranchStart } from '../../usecases/shared';
import type { FeatureScope } from '../host-feature';
import { afterwards, type FetchResult, type PushResult, recordGitState, REMOTE, storedGitState, type WorkspaceGit } from './git-common';

/**
 * Git of an isolated worktree: the sandbox holds its own clone in /workspace;
 * the host moves commits in and out as bundles (through the provider, binary
 * stdio) and talks to the remote with its own credentials. Everything the
 * sandbox prints is untrusted. See "Isolated mode" in docs/design.md.
 */

/** HostBridge's own refs for a worktree in the host repository (never a branch or remote). */
export const hostbridgeRefPrefix = (worktreeId: string) => `refs/hostbridge/${worktreeId}/`;

/** The host's refs the sandbox mirrors: remote-tracking branches and tags. */
async function syncedHostRefs(deps: CoreDeps, repo: string) {
  const [remotes, tags] = await Promise.all([deps.git.listRefs(repo, 'refs/remotes/'), deps.git.listRefs(repo, 'refs/tags/')]);
  return [...remotes, ...tags].filter((r) => isSyncedRef(r.ref));
}

/** Talks to one isolated sandbox's clone, as seen from one worktree folder (`ws`). */
class SandboxClone {
  constructor(
    private readonly deps: CoreDeps,
    private readonly sandbox: Sandbox,
    readonly ws: string,
  ) {}

  async user(): Promise<string> {
    if (this.sandbox.guestUser) return this.sandbox.guestUser;
    const who = await this.deps.provider.exec(this.sandbox.ref, ['id', '-un'], { timeoutMs: 30_000 });
    return who.stdout.trim() || 'root';
  }

  /** Runs a script in the sandbox; a non-zero exit becomes an error with the end of its output. */
  async run(label: string, argv: string[], opts: ExecOpts = {}) {
    const r = await this.deps.provider.exec(this.sandbox.ref, argv, { cwd: '/', timeoutMs: 120_000, user: await this.user(), ...opts });
    if (r.exitCode !== 0) {
      const detail = (r.stderr || r.stdout).trim().split('\n').slice(-4).join(' | ');
      throw new Error(`${label} in the sandbox exited with ${r.exitCode}${detail ? `: ${detail}` : ''}`);
    }
    return r;
  }

  /** Writes a bundle of the branch's commits that are on no remote into `file` on the host. */
  async bundleOut(branch: string, file: string, maxBytes: number): Promise<void> {
    const r = await this.deps.provider.exec(this.sandbox.ref, bundleOutArgv(this.ws, branch), {
      user: await this.user(),
      cwd: '/',
      stdoutFile: file,
      maxStdoutBytes: maxBytes,
      timeoutMs: 15 * 60_000,
    });
    if (r.truncated) throw new Error(`the sandbox's commits are larger than ${Math.round(maxBytes / 1048576)} MB (HB_BUNDLE_MAX_MB)`);
    if (r.exitCode !== 0) throw new Error(`git bundle in the sandbox exited with ${r.exitCode}: ${r.stderr.trim().slice(-300)}`);
  }

  async status(branch: string, defaultBranch: string | null): Promise<SandboxGitStatus> {
    const r = await this.deps.provider.exec(this.sandbox.ref, statusArgv(this.ws, branch, defaultBranch), {
      user: await this.user(),
      cwd: '/',
      timeoutMs: 60_000,
    });
    const status = parseSandboxGitStatus(r.stdout);
    if (!status) throw new Error(`the sandbox's git status could not be read${r.stderr.trim() ? `: ${r.stderr.trim().slice(-300)}` : ''}`);
    if (!status.workspace) throw new Error(`${this.ws} in the sandbox has no git clone`);
    return status;
  }
}

async function withTemp<T>(deps: CoreDeps, label: string, fn: (path: string) => Promise<T>): Promise<T> {
  const file = await deps.tempFiles.create(label);
  try {
    return await fn(file.path);
  } finally {
    await file.dispose();
  }
}

export class IsolatedWorkspaceGit implements WorkspaceGit {
  readonly #clone: SandboxClone;

  constructor(
    private readonly deps: CoreDeps,
    private readonly scope: FeatureScope,
  ) {
    if (!scope.sandbox) throw new Error('an isolated worktree needs its sandbox');
    this.#clone = new SandboxClone(deps, scope.sandbox, scope.worktree.guestPath);
  }

  get #repo() {
    return this.scope.project.hostPath;
  }
  get #branch() {
    return this.scope.worktree.branch ?? '';
  }

  async #status(): Promise<SandboxGitStatus> {
    const main = (await this.deps.git.repoInfo(this.#repo))?.defaultBranch ?? null;
    const status = await this.#clone.status(this.#branch, main);
    await recordGitState(this.deps, this.scope, toGitState(this.deps, status, this.#branch));
    return status;
  }

  async state(): Promise<GitState | null> {
    await this.#status();
    return storedGitState(this.deps, this.scope.worktree.id);
  }

  async inspect(): Promise<WorktreeInspection> {
    const s = await this.#status();
    // The sandbox is the only copy: what cannot be counted cannot be promised.
    if (s.otherUnpushed === null || s.stashes === null) throw new Error("the sandbox's other branches and stashes could not be counted");
    return {
      uncommitted: s.uncommitted,
      untracked: s.untracked,
      unpushed: s.unpushed,
      merged: s.merged,
      upstream: s.upstream ? { remote: REMOTE, branch: this.#branch } : null,
      head: s.head,
      ahead: s.ahead,
      behind: s.behind,
      sandboxOnly: { commits: s.otherUnpushed, stashes: s.stashes },
    };
  }

  async fetch(): Promise<FetchResult> {
    let warning: string | null = null;
    let remoteFetched = false;
    try {
      await this.deps.git.fetchRemote(this.#repo, REMOTE);
      remoteFetched = true;
    } catch (e) {
      warning = `Could not fetch from ${REMOTE} (${e instanceof Error ? e.message : String(e)}); the sandbox got what the host already had`;
    }
    const updatedRefs = await this.#syncRefs();
    return { remoteFetched, warning, updatedRefs, git: await storedGitState(this.deps, this.scope.worktree.id) };
  }

  /**
   * Host refs whose commits this sandbox already has or may have: what it is
   * synced with (remote-tracking branches, tags) and what it sent itself.
   */
  #givenRefs(): string[] {
    return ['refs/remotes/', 'refs/tags/', hostbridgeRefPrefix(this.scope.worktree.id)];
  }

  /** Sets the sandbox's remote-tracking refs and tags to the host's, sending only commits it lacks. */
  async #syncRefs(): Promise<number> {
    const before = await this.#status();
    const host = await syncedHostRefs(this.deps, this.#repo);
    const inSandbox = new Map(before.refs.map((r) => [r.ref, r.sha]));
    const onHost = new Set(host.map((r) => r.ref));
    const updates: RefUpdate[] = [];
    for (const r of host) if (inSandbox.get(r.ref) !== r.sha) updates.push({ ref: r.ref, sha: r.sha });
    for (const r of before.refs) if (!onHost.has(r.ref)) updates.push({ ref: r.ref, delete: true });
    if (updates.length === 0) return 0;

    // Commits the sandbox has and the host knows: the bundle leaves them out.
    const candidates = [...new Set([...before.refs.map((r) => r.sha), ...(before.head ? [before.head] : [])])];
    const exclude = await this.deps.git.knownCommits(this.#repo, candidates);
    const send = updates.flatMap((u) => ('sha' in u ? [u.ref] : []));
    await withTemp(this.deps, 'fetch', async (file) => {
      if (send.length) await this.deps.git.createBundle(this.#repo, file, send, exclude);
      await this.#clone.run('git fetch', fetchInArgv(this.#clone.ws, updates, this.#branch), { stdinFile: file, timeoutMs: 15 * 60_000 });
    });
    await this.#status();
    return updates.length;
  }

  async push(): Promise<Result<PushResult, DomainError>> {
    const branch = this.#branch;
    const status = await this.#status();
    if (!status.head) return err(errors.invalidArguments([{ path: 'branch', message: `${branch} does not exist in the sandbox` }]));
    // The head the sandbox reports is only a claim. It is pushed as is only when
    // it is a commit the sandbox was given; otherwise the commits come in as a
    // bundle, which may build only on commits the sandbox was given.
    const given = this.#givenRefs();
    let from = status.head;
    if (!(await this.deps.git.reachableFrom(this.#repo, status.head, given))) {
      from = await withTemp(this.deps, 'push', async (file) => {
        await this.#clone.bundleOut(branch, file, this.deps.settings.bundleMaxBytes);
        return this.deps.git.fetchBundle(this.#repo, file, `refs/heads/${branch}`, `${hostbridgeRefPrefix(this.scope.worktree.id)}head`, given);
      });
    }
    const outcome = await this.deps.git.pushRef(this.#repo, REMOTE, from, branch);
    if (!outcome.ok) return err(errors.pushRejected(outcome.rejected, outcome.message));
    // The host's origin/<branch> moved: mirror it (and anything else new) into the sandbox.
    const warning = await afterwards('Updating the sandbox (run git_fetch)', () => this.#syncRefs());
    return ok({ branch, sha: outcome.sha, warning, git: await storedGitState(this.deps, this.scope.worktree.id) });
  }
}

function toGitState(deps: CoreDeps, s: SandboxGitStatus, branch: string): GitState {
  return {
    checkedAt: deps.clock.now().toISOString(),
    head: s.head,
    otherBranch: s.current && s.current !== branch ? s.current : null,
    upstream: s.upstream,
    ahead: s.ahead,
    behind: s.behind,
    unpushed: s.unpushed,
    changed: s.uncommitted.length,
    untracked: s.untracked.length,
    merged: s.merged,
  };
}

/**
 * Seeds an isolated worktree's folder (provisioning step `workspace.seed`):
 * the host's remote-tracking refs and tags, plus the branch or its base when
 * only local on the host, go in as one bundle; the sandbox checks out the
 * branch like `git worktree add` would, as a worktree of the sandbox's one clone (worktrees made before sandboxes
 * could be shared have the clone itself in /workspace). Idempotent.
 */
export async function seedWorkspace(deps: CoreDeps, project: Project, worktree: Worktree, sandbox: Sandbox): Promise<void> {
  const branch = worktree.branch;
  if (!branch) throw new Error('an isolated worktree needs a branch');
  const repo = project.hostPath;
  // Offline is fine: the sandbox then starts from what the host already has.
  await deps.git.fetchRemote(repo, REMOTE).catch(() => {});
  const synced = (await syncedHostRefs(deps, repo)).map((r) => r.ref);
  const { start, local } = await sandboxStart(deps, repo, worktree, synced);
  const identity = await deps.git.identity(repo);
  const clone = new SandboxClone(deps, sandbox, worktree.guestPath);
  await withTemp(deps, 'seed', async (file) => {
    if (!(await deps.git.createBundle(repo, file, [...synced, ...local], []))) {
      throw new Error('the repository has no commits to copy into the sandbox');
    }
    await clone.run('workspace setup', prepareWorkspaceArgv(WORKSPACE_ROOT, await clone.user()), { user: 'root' });
    const argv = hasOwnClone(worktree)
      ? seedArgv(worktree.guestPath, branch, start, identity)
      : seedWorktreeArgv(SHARED_REPO_PATH, worktree.guestPath, branch, start, identity);
    await clone.run('git seed', argv, { stdinFile: file, timeoutMs: 15 * 60_000 });
  });
  await new IsolatedWorkspaceGit(deps, { project, worktree, sandbox }).state().catch(() => null);
}

/** Where the branch starts in the sandbox, and which local host refs the bundle must carry for it. */
async function sandboxStart(deps: CoreDeps, repo: string, worktree: Worktree, synced: string[]): Promise<{ start: BranchStart; local: string[] }> {
  const branch = worktree.branch ?? '';
  const start = await resolveBranchStart(deps, repo, worktree);
  if (!start.create) return { start: { how: 'existing' }, local: [`refs/heads/${branch}`] };
  if (start.track) return { start: { how: 'track', ref: `refs/remotes/${start.track.remote}/${start.track.branch}` }, local: [] };
  if (start.base) return { start: { how: 'new', ref: start.base }, local: start.base.startsWith('refs/heads/') ? [start.base] : [] };
  const main = (await deps.git.repoInfo(repo))?.defaultBranch;
  if (!main) throw new Error('the repository has no default branch to start from');
  const onRemote = `refs/remotes/${REMOTE}/${main}`;
  if (synced.includes(onRemote)) return { start: { how: 'new', ref: onRemote }, local: [] };
  return { start: { how: 'new', ref: `refs/heads/${main}` }, local: [`refs/heads/${main}`] };
}
