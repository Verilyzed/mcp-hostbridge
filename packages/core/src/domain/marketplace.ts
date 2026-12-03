import { z } from 'zod';
import { isSafeRelative, PALETTE_ID } from './palette';

export const SourceKind = z.enum(['folder', 'git']);
export type SourceKind = z.infer<typeof SourceKind>;

/** HostBridge's own marketplace (`marketplace/` in its repository): always listed, on by default, never removed. */
export const BUILTIN_SOURCE_ID = 'hostbridge';

/** A palette marketplace: a folder or git repository with an `index.json`. */
export const MarketplaceSource = z.object({
  id: z.string(),
  name: z.string(),
  kind: SourceKind,
  /** Absolute folder path, or a git URL (https:// or ssh). */
  location: z.string(),
  /** Shipped with HostBridge: can be turned off, not removed. */
  builtin: z.boolean().default(false),
  /** Off: not browsed, offers no updates; installed palettes keep working. */
  enabled: z.boolean().default(true),
  lastRefreshedAt: z.string().nullable(),
  lastError: z.string().nullable(),
  createdAt: z.string(),
});
export type MarketplaceSource = z.infer<typeof MarketplaceSource>;

export const AddSourceInput = z.object({
  name: z.string().trim().min(1).max(80),
  kind: SourceKind,
  location: z.string().trim().min(1).max(1024),
});

export const MarketIndex = z.object({
  schemaVersion: z.literal(1),
  name: z.string().max(100).optional(),
  palettes: z
    .array(
      z.object({
        id: z.string().regex(PALETTE_ID),
        version: z.string().min(1).max(50),
        path: z.string().min(1).max(500).refine(isSafeRelative, 'path must stay inside the source'),
        name: z.string().max(100).optional(),
        description: z.string().max(1000).optional(),
      }),
    )
    .max(1000),
});
export type MarketIndex = z.infer<typeof MarketIndex>;

/** One palette version offered by a source, as the palette browser shows it. */
export interface CatalogEntry {
  sourceId: string;
  sourceName: string;
  id: string;
  version: string;
  name: string;
  description: string;
  /** The version of this palette the project has installed, if any. */
  installedVersion: string | null;
  /** Newer than the installed version. */
  newer: boolean;
  /** Fits the project's detected stack. */
  suggested: boolean;
}

const GIT_HTTPS = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?\/[A-Za-z0-9._~\/-]+$/;
const GIT_SSH = /^(ssh:\/\/)?[A-Za-z0-9._-]+@[A-Za-z0-9.-]+(:\d+)?[:/][A-Za-z0-9._~\/-]+$/;

export function sourceLocationProblem(kind: SourceKind, location: string): string | null {
  if (kind === 'folder') return location.startsWith('/') ? null : 'A folder source needs an absolute path';
  if (GIT_HTTPS.test(location) || GIT_SSH.test(location)) return null;
  return 'A git source needs an https:// or ssh URL (git@host:org/repo.git)';
}

/** Numeric semver comparison; pre-release tags sort by their numbers. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
