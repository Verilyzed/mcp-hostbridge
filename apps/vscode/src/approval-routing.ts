/**
 * Which VS Code window pops up a pending approval. Popups cannot be closed from
 * code, so only the window of the worktree the request belongs to shows one.
 * Other windows list it quietly and pop up only if it stays undecided for
 * `graceMs` (the owning window is probably not open).
 */
export const FALLBACK_GRACE_MS = 20_000;

export interface RoutingInput {
  approvalWorktreeId: string;
  /** The worktree this window is in, or null when it is not a HostBridge folder. */
  windowWorktreeId: string | null;
  firstSeenMs: number;
  nowMs: number;
  graceMs?: number;
}

export function shouldPopUp(i: RoutingInput): boolean {
  if (i.windowWorktreeId !== null && i.windowWorktreeId === i.approvalWorktreeId) return true;
  return i.nowMs - i.firstSeenMs >= (i.graceMs ?? FALLBACK_GRACE_MS);
}
