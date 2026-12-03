import { z } from 'zod';
import { ProjectConfig } from './project-config';
import { StackInfo } from './stack';
import { FeatureSettings } from './host-feature';
import { GitAuth } from './git-auth';
import { WorkspaceMode } from './worktree';

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  /** Unique, url- and hostname-safe; used to name sandboxes (`hb-<slug>`). */
  slug: z.string(),
  /** Canonical (realpath) absolute host folder. */
  hostPath: z.string(),
  /** Preselected mode for new worktrees; each worktree keeps its own. */
  defaultMode: WorkspaceMode,
  stack: StackInfo,
  /** The accepted `.hostbridge/project.json`; the only configuration the daemon uses. */
  config: ProjectConfig,
  /** Hash of the file text the user accepted; null while no file exists. */
  configHash: z.string().nullable(),
  /** Sandboxes start Claude with the host's shared login; false = log in per VM. Local, not in project.json. */
  sharedClaudeLogin: z.boolean(),
  /** How the host authenticates git and GitHub for this project. Local, not in project.json. */
  gitAuth: GitAuth,
  /** Which host features are on and how their tools are approved. Local, not in project.json. */
  features: FeatureSettings,
  createdAt: z.string(),
});
export type Project = z.infer<typeof Project>;

export const AddProjectInput = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80),
  hostPath: z
    .string()
    .trim()
    .min(1, 'Folder is required')
    .max(1024)
    .refine((p) => p.startsWith('/'), 'Folder must be an absolute path'),
});
export type AddProjectInput = z.infer<typeof AddProjectInput>;

/** Lowercase, `[a-z0-9-]`, no leading/trailing dash, at most 40 characters. */
export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug || 'project';
}
