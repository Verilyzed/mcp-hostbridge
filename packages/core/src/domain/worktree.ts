import { z } from 'zod';
import { GitState } from './git-state';

/**
 * How the code reaches the sandbox: `mounted` shares a host folder at /workspace;
 * `isolated` keeps its own git clone there and talks to the host only through git.
 */
export const WorkspaceMode = z.enum(['mounted', 'isolated']);
export type WorkspaceMode = z.infer<typeof WorkspaceMode>;

/** See "Long-running operations are state machines" in docs/design.md. */
export const WorktreeState = z.enum(['creating', 'ready', 'failed', 'deleting']);
export type WorktreeState = z.infer<typeof WorktreeState>;

export const ProvisionStep = z.enum([
  'git.worktree',
  'sandbox.create',
  'sandbox.start',
  'sandbox.verify',
  'sandbox.bootstrap',
  'workspace.seed',
]);
export type ProvisionStep = z.infer<typeof ProvisionStep>;

/** A branch to start a new branch from: local (`remote` null) or remote-tracking. */
export const BaseBranch = z.object({ remote: z.string().min(1).nullable(), branch: z.string().min(1) }).strict();
export type BaseBranch = z.infer<typeof BaseBranch>;

/** The full ref name of a base branch; never ambiguous with tags or other branches. */
export const baseRef = (b: BaseBranch) => (b.remote ? `refs/remotes/${b.remote}/${b.branch}` : `refs/heads/${b.branch}`);

export const Worktree = z.object({
  id: z.string(),
  projectId: z.string(),
  /** null for the project's default worktree (its main folder). */
  branch: z.string().nullable(),
  isDefault: z.boolean(),
  /** Chosen at creation, fixed for life. The main folder is always mounted. */
  mode: WorkspaceMode,
  /** The host folder mounted at /workspace; null for isolated worktrees, which have none. */
  hostPath: z.string().nullable(),
  /**
   * Branch worktrees only: the main repository's `.git` folder. Git inside the
   * worktree needs it, so it is mounted at this same path in the sandbox.
   */
  gitCommonDir: z.string().nullable(),
  /** New branches only: what the branch starts from. Null: the default branch. */
  baseBranch: BaseBranch.nullable(),
  /** The sandbox this worktree lives in; null until provisioning has created or chosen one. */
  sandboxId: z.string().nullable(),
  /** Where the worktree is inside its sandbox (`/workspace` while a sandbox holds one). */
  guestPath: z.string(),
  /** Last known git state of the worktree's branch (host git when mounted, reported by the sandbox when isolated). */
  git: GitState.nullable(),
  state: WorktreeState,
  completedSteps: z.array(ProvisionStep),
  lastError: z.string().nullable(),
  updatedAt: z.string(),
});
export type Worktree = z.infer<typeof Worktree>;

// ready -> failed is an addition to the diagram in the design doc: a re-check that
// finds the sandbox no longer isolated must take it out of service.
const transitions: Record<WorktreeState, readonly WorktreeState[]> = {
  creating: ['ready', 'failed'],
  ready: ['deleting', 'failed'],
  failed: ['creating', 'deleting'],
  deleting: ['failed'],
};

export function canTransition(from: WorktreeState, to: WorktreeState): boolean {
  return transitions[from].includes(to);
}

/** A subset of `git check-ref-format --branch`, strict enough to use in paths and argv. */
export function branchNameProblem(name: string): string | null {
  if (!name || name.length > 200) return 'must be 1 to 200 characters';
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) return 'may only contain letters, digits, . _ / and -';
  if (name.startsWith('-') || name.startsWith('/') || name.endsWith('/')) return 'cannot start with - or / or end with /';
  if (name.includes('..') || name.includes('//') || name.includes('@{')) return 'cannot contain .. or //';
  if (name.endsWith('.') || name.endsWith('.lock')) return 'cannot end with . or .lock';
  if (name.split('/').some((part) => part.startsWith('.'))) return 'no part may start with .';
  if (name === 'HEAD') return 'HEAD is reserved';
  return null;
}

/** Branch name as a single path segment: `feature/login` -> `feature-login`. */
export const branchSlug = (branch: string) => branch.replace(/\//g, '-');
