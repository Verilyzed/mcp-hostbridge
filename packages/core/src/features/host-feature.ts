import type { z } from 'zod';
import type { DomainError } from '../domain/errors';
import type { FeatureHealth, ToolApproval } from '../domain/host-feature';
import type { Project } from '../domain/project';
import type { Result } from '../domain/result';
import type { Sandbox } from '../domain/sandbox';
import type { WorkspaceMode, Worktree } from '../domain/worktree';

/** What a feature tool acts on. Bound by the channel (agent) or the URL (user), never by tool input. */
export interface FeatureScope {
  project: Project;
  worktree: Worktree;
  sandbox: Sandbox | null;
}

/**
 * One MCP tool of a host feature. Its input is a zod schema (validation and the
 * JSON schema the agent sees come from it); everything else it needs comes
 * from the scope, so the agent can never point it at another branch or repo.
 */
export interface FeatureTool<I, O> {
  readonly name: string;
  /** For the agent (MCP tool description). */
  readonly description: string;
  readonly input: z.ZodType<I>;
  readonly defaultApproval: ToolApproval;
  /** Whether this worktree can use the tool at all (e.g. push needs a branch). */
  appliesTo(worktree: Worktree): boolean;
  /** What the user sees in approvals and the audit log. */
  describe(scope: FeatureScope, input: I): Promise<{ argv: string[]; summary: string }>;
  run(scope: FeatureScope, input: I): Promise<Result<O, DomainError>>;
  /** One line for the audit log. */
  report(output: O): string;
}

/** A tool with its input and output types erased, for the registry. */
export type AnyFeatureTool = FeatureTool<unknown, unknown>;

/** Erases a tool's types once, where it is defined; the runner only ever passes it its own parsed input. */
export const defineTool = <I, O>(tool: FeatureTool<I, O>): AnyFeatureTool => tool as unknown as AnyFeatureTool;

export interface HostFeature {
  readonly id: string;
  readonly name: string;
  /** For the user (Host features panel). */
  readonly description: string;
  readonly modes: readonly WorkspaceMode[];
  readonly enabledByDefault: boolean;
  readonly tools: readonly AnyFeatureTool[];
  /** Whether the Mac side is ready (e.g. `gh` logged in). Absent: always ready. */
  health?(project: Project): Promise<FeatureHealth>;
}
