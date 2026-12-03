import { type SandboxMount, WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { branchSlug, type ProvisionStep, type Worktree, type WorkspaceMode } from '../domain/worktree';
import type { ProbeExpectation } from './isolation-probe';

/**
 * Everything that differs between mounted and isolated worktrees, in one place.
 * The rest (state machine, sandbox, relay, login, UI) is shared. See
 * "Isolated mode" in docs/design.md.
 */

/**
 * Where an isolated sandbox keeps its one clone; its worktrees are `git worktree`s of it
 * at `/workspace/<branch slug>`. (A branch name cannot start with `.`, so no worktree clashes with it.)
 */
export const SHARED_REPO_PATH = `${WORKSPACE_GUEST_PATH}/.repo`;

/** Where a worktree lives in its sandbox: mounted ones own `/workspace`, isolated ones get a folder of their own. */
export function guestPathFor(mode: WorkspaceMode, branch: string | null): string {
  return mode === 'isolated' && branch ? `${WORKSPACE_GUEST_PATH}/${branchSlug(branch)}` : WORKSPACE_GUEST_PATH;
}

/** Isolated worktrees made before sandboxes could be shared have their clone in `/workspace` itself. */
export const hasOwnClone = (worktree: Pick<Worktree, 'mode' | 'guestPath'>) =>
  worktree.mode === 'isolated' && worktree.guestPath === WORKSPACE_GUEST_PATH;

/** The host folders a worktree's sandbox may see: none in isolated mode. */
export function sandboxMounts(worktree: Pick<Worktree, 'mode' | 'hostPath' | 'gitCommonDir'>): SandboxMount[] {
  if (worktree.mode === 'isolated' || !worktree.hostPath) return [];
  return [
    { hostPath: worktree.hostPath, guestPath: WORKSPACE_GUEST_PATH },
    // A branch worktree's `.git` file points into the main repository; git inside needs it at the same path.
    ...(worktree.gitCommonDir ? [{ hostPath: worktree.gitCommonDir, guestPath: worktree.gitCommonDir }] : []),
  ];
}

/** What the isolation probe must find: exactly the mounts above, nothing else. */
export function probeExpectation(worktree: Pick<Worktree, 'mode' | 'hostPath' | 'gitCommonDir'>): ProbeExpectation {
  return { workspace: WORKSPACE_GUEST_PATH, hostMounts: sandboxMounts(worktree).map((m) => m.guestPath) };
}

/** Provisioning steps in order. Mounted branch worktrees start with `git worktree add`; isolated ones end with the clone. */
export function provisionSteps(worktree: Worktree): ProvisionStep[] {
  const steps: ProvisionStep[] = ['sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap'];
  if (worktree.mode === 'isolated') return [...steps, 'workspace.seed'];
  return worktree.isDefault ? steps : ['git.worktree', ...steps];
}

/**
 * Host commands need the agent's code on the host and would run it there, which
 * isolated mode exists to avoid. Isolated sandboxes run their own code.
 */
export function hostCommandsAllowed(worktree: Worktree): boolean {
  return worktree.mode === 'mounted';
}

export const HOST_COMMANDS_OFF =
  'host commands are off in isolated worktrees: the sandbox runs its own code. Use git_fetch and git_push to reach the remote; a worktree that needs host tools uses mounted mode';
