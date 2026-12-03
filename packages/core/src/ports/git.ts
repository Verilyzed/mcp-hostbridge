export interface RepoInfo {
  /** Canonical top folder of the working tree. */
  topLevel: string;
  /** Canonical path of the shared `.git` folder. */
  commonDir: string;
  /** e.g. `main`; from origin/HEAD, else the current branch. */
  defaultBranch: string | null;
}

export interface WorktreeInspection {
  /** Changed tracked files (porcelain paths). */
  uncommitted: string[];
  untracked: string[];
  /** Commits that are only on this branch (on no other branch and no remote): deleting the branch loses them. */
  unpushed: number;
  /** The branch is contained in the default branch (locally or on its remote). */
  merged: boolean;
  /** Upstream as `remote/branch`, if set. */
  upstream: { remote: string; branch: string } | null;
  /** The branch's head commit; null if the branch does not exist. */
  head: string | null;
  /** Commits on the branch not on its upstream, and the other way round (0 without upstream). */
  ahead: number;
  behind: number;
  /**
   * Isolated worktrees: other work in the sandbox's clone that is lost with it
   * (commits on other local branches or a detached HEAD that are on no remote,
   * and stashes). Null for mounted worktrees: the host repository keeps those.
   */
  sandboxOnly: { commits: number; stashes: number } | null;
}

export interface BranchList {
  local: string[];
  /** Remote-tracking branches, without `<remote>/HEAD`. */
  remote: { remote: string; branch: string }[];
}

/**
 * Git on the host. The repository is writable by the agent, so every call must
 * run with hooks, fsmonitor and filter drivers disabled, and remote operations
 * must refuse repo-local credential, ssh and URL rewrite settings.
 */
export interface GitPort {
  repoInfo(path: string): Promise<RepoInfo | null>;
  branchExists(repo: string, branch: string): Promise<boolean>;
  worktreeList(repo: string): Promise<{ path: string; branch: string | null }[]>;
  listBranches(repo: string): Promise<BranchList>;
  /**
   * Adds a worktree at `path`. With `create` the branch is new: it tracks
   * `track` (a remote branch of the same name) when given, else it starts
   * from `base` (a full ref, without tracking it), else from the default branch.
   */
  worktreeAdd(
    repo: string,
    path: string,
    branch: string,
    opts: { create: boolean; track?: { remote: string; branch: string }; base?: string },
  ): Promise<void>;
  worktreeRemove(repo: string, path: string, opts: { force: boolean }): Promise<void>;
  worktreePrune(repo: string): Promise<void>;
  inspect(worktreePath: string, branch: string, defaultBranch: string | null): Promise<WorktreeInspection>;
  /** Commits reachable only from this branch (no other branch, no remote). */
  commitsOnlyOn(repo: string, branch: string): Promise<number>;
  deleteBranch(repo: string, branch: string, opts: { force: boolean }): Promise<void>;
  deleteRemoteBranch(repo: string, remote: string, branch: string): Promise<void>;

  // --- isolated worktrees: code moves as bundles; remote access uses the host's credentials ---

  /** `user.name` / `user.email` from the user's global config (never the repository's). */
  identity(repo: string): Promise<{ name: string; email: string }>;
  /** `git fetch <remote> --prune` with the host's credentials (same safety checks as remote branch delete). */
  fetchRemote(repo: string, remote: string): Promise<void>;
  /** `git ls-remote --heads <remote>` with the project's git auth, after the same safety checks; throws with git's message when it fails. */
  checkRemote(repo: string, remote: string): Promise<void>;
  /** Every ref under `prefix` (e.g. `refs/remotes/`) with its commit id; symbolic refs are skipped. */
  listRefs(repo: string, prefix: string): Promise<{ ref: string; sha: string }[]>;
  /** The subset of `shas` that are commits in this repository. */
  knownCommits(repo: string, shas: readonly string[]): Promise<string[]>;
  /**
   * True when commit `sha` is reachable from a ref under one of `prefixes`
   * (each like `refs/remotes/`). False for an unknown commit.
   */
  reachableFrom(repo: string, sha: string, prefixes: readonly string[]): Promise<boolean>;
  /**
   * Writes a bundle of `refs` without the commits reachable from `exclude`
   * (commit ids) to `file`. False when there is nothing to send.
   */
  createBundle(repo: string, file: string, refs: readonly string[], exclude: readonly string[]): Promise<boolean>;
  /**
   * Verifies a bundle from a sandbox and fetches exactly `from` (a ref in the
   * bundle) into `to`, with object checks. Every commit the bundle builds on
   * (its prerequisites) must be reachable from refs under `basesWithin`, so a
   * bundle cannot claim host commits the sandbox was never given. Returns the
   * fetched commit id.
   */
  fetchBundle(repo: string, file: string, from: string, to: string, basesWithin: readonly string[]): Promise<string>;
  /**
   * Pushes `from` (a commit id, `refs/heads/<branch>` itself, or a HostBridge
   * ref) to `<remote>`'s `refs/heads/<branch>`; never forced. `setUpstream`
   * (only with `refs/heads/<branch>`) makes the local branch track it.
   */
  pushRef(repo: string, remote: string, from: string, branch: string, opts?: { setUpstream?: boolean }): Promise<PushOutcome>;
  /** The remote's URL, after the same safety checks as fetch and push. */
  remoteUrl(repo: string, remote: string): Promise<string>;
  /** Deletes every ref under `prefix` (HostBridge's own `refs/hostbridge/<worktree>/`). */
  deleteRefs(repo: string, prefix: string): Promise<void>;
}

export type PushOutcome =
  | { ok: true; sha: string }
  /** The remote has commits the push does not contain: fetch and rebase first. */
  | { ok: false; rejected: 'non-fast-forward' | 'other'; message: string };
