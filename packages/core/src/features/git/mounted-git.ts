import { errors, type DomainError } from '../../domain/errors';
import { err, ok, type Result } from '../../domain/result';
import type { GitState } from '../../domain/sandbox';
import type { WorktreeInspection } from '../../ports/git';
import type { CoreDeps } from '../../usecases/deps';
import type { FeatureScope } from '../host-feature';
import { afterwards, type FetchResult, type PushResult, recordGitState, REMOTE, storedGitState, type WorkspaceGit } from './git-common';

/**
 * Git of a mounted worktree: the worktree folder is a git worktree of the host
 * repository, so the host's (hardened) git does everything directly; the
 * sandbox sees new `origin/*` refs at once through the shared `.git`.
 */
export class MountedWorkspaceGit implements WorkspaceGit {

  constructor(
    private readonly deps: CoreDeps,
    private readonly scope: FeatureScope,
  ) {}

  get #repo() {
    return this.scope.project.hostPath;
  }

  async inspect(): Promise<WorktreeInspection> {
    const { worktree } = this.scope;
    if (!worktree.hostPath || !worktree.branch) throw new Error('the main folder has no branch of its own');
    const main = (await this.deps.git.repoInfo(this.#repo))?.defaultBranch ?? null;
    return this.deps.git.inspect(worktree.hostPath, worktree.branch, main);
  }

  async state(): Promise<GitState | null> {
    if (!this.scope.worktree.branch) return null;
    const i = await this.inspect();
    await recordGitState(this.deps, this.scope, {
      checkedAt: this.deps.clock.now().toISOString(),
      head: i.head,
      otherBranch: null,
      upstream: i.upstream !== null,
      ahead: i.ahead,
      behind: i.behind,
      unpushed: i.unpushed,
      changed: i.uncommitted.length,
      untracked: i.untracked.length,
      merged: i.merged,
    });
    return storedGitState(this.deps, this.scope.worktree.id);
  }

  async fetch(): Promise<FetchResult> {
    const before = await this.#refs();
    let warning: string | null = null;
    let remoteFetched = false;
    try {
      await this.deps.git.fetchRemote(this.#repo, REMOTE);
      remoteFetched = true;
    } catch (e) {
      warning = `Could not fetch from ${REMOTE}: ${e instanceof Error ? e.message : String(e)}`;
    }
    const after = await this.#refs();
    const updatedRefs = [...new Set([...before.keys(), ...after.keys()])].filter((ref) => before.get(ref) !== after.get(ref)).length;
    warning ??= await afterwards('Reading the git state', () => this.state());
    return { remoteFetched, warning, updatedRefs, git: await storedGitState(this.deps, this.scope.worktree.id) };
  }

  async push(): Promise<Result<PushResult, DomainError>> {
    const branch = this.scope.worktree.branch;
    if (!branch) return err(errors.invalidArguments([{ path: 'branch', message: 'the main folder has no branch of its own to push' }]));
    if (!(await this.deps.git.branchExists(this.#repo, branch))) {
      return err(errors.invalidArguments([{ path: 'branch', message: `${branch} does not exist` }]));
    }
    const outcome = await this.deps.git.pushRef(this.#repo, REMOTE, `refs/heads/${branch}`, branch, { setUpstream: true });
    if (!outcome.ok) return err(errors.pushRejected(outcome.rejected, outcome.message));
    const warning = await afterwards('Reading the git state', () => this.state());
    return ok({ branch, sha: outcome.sha, warning, git: await storedGitState(this.deps, this.scope.worktree.id) });
  }

  async #refs(): Promise<Map<string, string>> {
    const [remotes, tags] = await Promise.all([this.deps.git.listRefs(this.#repo, 'refs/remotes/'), this.deps.git.listRefs(this.#repo, 'refs/tags/')]);
    return new Map([...remotes, ...tags].map((r) => [r.ref, r.sha]));
  }
}
