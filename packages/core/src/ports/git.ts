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
}
