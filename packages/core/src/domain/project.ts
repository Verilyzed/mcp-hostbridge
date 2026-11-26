import { z } from 'zod';

export const ProjectMode = z.enum(['mounted', 'isolated']);
export type ProjectMode = z.infer<typeof ProjectMode>;

export const Project = z.object({
  id: z.string(),
  name: z.string(),
  /** Unique, url- and hostname-safe; used to name sandboxes (`hb-<slug>`). */
  slug: z.string(),
  /** Canonical (realpath) absolute host folder. */
  hostPath: z.string(),
  mode: ProjectMode,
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
