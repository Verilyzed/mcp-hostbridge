import { z } from 'zod';
import type { WorkspaceMode } from './worktree';

/**
 * Host features: capabilities HostBridge itself implements on the Mac (git,
 * pull requests, …). The Mac holds the secrets and does the work; the sandbox
 * only gets results. Unlike host commands they are fixed code, so isolated
 * sandboxes may use them. See "Host features" in docs/design.md.
 */

export const ToolApproval = z.enum(['auto', 'ask']);
export type ToolApproval = z.infer<typeof ToolApproval>;

/** Per project, stored locally (not in project.json, which the agent can edit). */
export const FeatureSettings = z
  .object({
    /** Feature id -> on/off. Missing: the feature's default. */
    enabled: z.record(z.string(), z.boolean()).default({}),
    /** Tool name -> approval. Missing: the tool's default. */
    approvals: z.record(z.string(), ToolApproval).default({}),
  })
  .strict();
export type FeatureSettings = z.infer<typeof FeatureSettings>;

export const NO_FEATURE_SETTINGS: FeatureSettings = { enabled: {}, approvals: {} };

/** Whether the host side of a feature is ready (e.g. `gh` installed and logged in). */
export interface FeatureHealth {
  ok: boolean;
  detail: string;
}

/** Read model for the UI's *Host features* panel. */
export interface FeatureInfo {
  id: string;
  name: string;
  description: string;
  modes: readonly WorkspaceMode[];
  enabled: boolean;
  enabledByDefault: boolean;
  tools: { name: string; description: string; approval: ToolApproval; defaultApproval: ToolApproval }[];
  health: FeatureHealth | null;
}

/**
 * MCP tool names of every host feature. Reserved: no palette command may take
 * them (a test checks this list against the registry).
 */
export const FEATURE_TOOL_NAMES = ['git_fetch', 'git_push', 'pr_create', 'pr_view', 'pr_checks', 'pr_comment'] as const;

/** Audit rows of feature tools carry this palette id prefix, e.g. `feature:git`. */
export const featurePaletteId = (featureId: string) => `feature:${featureId}`;
