import { z } from 'zod';

/** See "Long-running operations are state machines" in docs/design.md. */
export const WorktreeState = z.enum(['creating', 'ready', 'failed', 'deleting']);
export type WorktreeState = z.infer<typeof WorktreeState>;

export const ProvisionStep = z.enum(['sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap']);
export type ProvisionStep = z.infer<typeof ProvisionStep>;

export const Worktree = z.object({
  id: z.string(),
  projectId: z.string(),
  /** null for the project's default worktree (its main folder). */
  branch: z.string().nullable(),
  isDefault: z.boolean(),
  hostPath: z.string(),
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
