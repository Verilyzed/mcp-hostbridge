import { errors, type DomainError } from '../domain/errors';
import {
  AddSourceInput,
  BUILTIN_SOURCE_ID,
  type CatalogEntry,
  compareVersions,
  type MarketplaceSource,
  sourceLocationProblem,
} from '../domain/marketplace';
import { err, ok, type Result } from '../domain/result';
import type { CoreDeps } from './deps';
import { readIndex } from './palette-sources';
import { refreshStack } from './stack';

/** Marketplace sources (HostBridge's own plus added ones) and the catalog the palette browser shows. */
export function marketplaceUseCases(deps: CoreDeps) {
  const now = () => deps.clock.now().toISOString();
  const changed = (sourceId: string) => deps.events.publish({ type: 'MarketplaceChanged', at: now(), sourceId });

  async function refresh(source: MarketplaceSource): Promise<MarketplaceSource> {
    let lastError: string | null = null;
    try {
      await deps.marketplace.refresh(source);
      const index = await readIndex(deps, source);
      if (!index.ok) lastError = index.error.message;
    } catch (e) {
      lastError = (e as Error).message;
    }
    const next = { ...source, lastRefreshedAt: now(), lastError };
    await deps.sources.save(next);
    changed(source.id);
    return next;
  }

  return {
    listSources: () => deps.sources.list(),

    /**
     * Makes sure HostBridge's own marketplace is listed and points at this
     * install's `marketplace/` folder. Keeps the user's on/off choice.
     */
    async ensureBuiltinSource(location: string): Promise<MarketplaceSource> {
      const existing = await deps.sources.get(BUILTIN_SOURCE_ID);
      const source: MarketplaceSource = {
        id: BUILTIN_SOURCE_ID,
        name: 'HostBridge',
        kind: 'folder',
        location,
        builtin: true,
        enabled: existing?.enabled ?? true,
        lastRefreshedAt: existing?.lastRefreshedAt ?? null,
        lastError: existing?.lastError ?? null,
        createdAt: existing?.createdAt ?? now(),
      };
      await deps.sources.save(source);
      return refresh(source);
    },

    async addSource(raw: unknown): Promise<Result<MarketplaceSource, DomainError>> {
      const parsed = AddSourceInput.safeParse(raw);
      if (!parsed.success) {
        return err(errors.invalidArguments(parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))));
      }
      const problem = sourceLocationProblem(parsed.data.kind, parsed.data.location);
      if (problem) return err(errors.invalidArguments([{ path: 'location', message: problem }]));
      const source: MarketplaceSource = {
        id: deps.ids.next('src'),
        ...parsed.data,
        builtin: false,
        enabled: true,
        lastRefreshedAt: null,
        lastError: null,
        createdAt: now(),
      };
      await deps.sources.save(source);
      return ok(await refresh(source));
    },

    async refreshSource(sourceId: string): Promise<Result<MarketplaceSource, DomainError>> {
      const source = await deps.sources.get(sourceId);
      if (!source) return err(errors.sourceNotFound(sourceId));
      const next = await refresh(source);
      return next.lastError ? err(errors.sourceInvalid(next.lastError)) : ok(next);
    },

    /** Off: not browsed and offers no updates. Installed palettes keep working (their content is stored). */
    async setSourceEnabled(sourceId: string, enabled: boolean): Promise<Result<MarketplaceSource, DomainError>> {
      const source = await deps.sources.get(sourceId);
      if (!source) return err(errors.sourceNotFound(sourceId));
      const next = { ...source, enabled };
      await deps.sources.save(next);
      changed(sourceId);
      return ok(next);
    },

    async removeSource(sourceId: string): Promise<Result<null, DomainError>> {
      const source = await deps.sources.get(sourceId);
      if (!source) return err(errors.sourceNotFound(sourceId));
      if (source.builtin) return err(errors.invalidArguments([{ path: 'source', message: `${source.name} ships with HostBridge: turn it off instead` }]));
      await deps.marketplace.forget(source).catch(() => {});
      await deps.sources.delete(sourceId);
      changed(sourceId);
      return ok(null);
    },

    /**
     * Every palette in the enabled sources, newest version of each per source,
     * for one project: installed version, newer, fits its stack. Suggested first.
     */
    async browseCatalog(projectId: string): Promise<Result<{ entries: CatalogEntry[]; problems: string[] }, DomainError>> {
      const found = await deps.projects.get(projectId);
      if (!found) return err(errors.projectNotFound(projectId));
      // Suggestions follow the folder as it is now, not as it was when the project was added.
      const project = await refreshStack(deps, found);
      const installed = new Map(project.config.palettes.map((r) => [r.id, r.version]));
      const suggested = new Set(project.stack.suggestedPalettes);
      const entries: CatalogEntry[] = [];
      const problems: string[] = [];
      for (const source of await deps.sources.list()) {
        if (!source.enabled) continue;
        const index = await readIndex(deps, source);
        if (!index.ok) {
          problems.push(index.error.message);
          continue;
        }
        const newest = new Map<string, (typeof index.value.palettes)[number]>();
        for (const p of index.value.palettes) {
          const seen = newest.get(p.id);
          if (!seen || compareVersions(p.version, seen.version) > 0) newest.set(p.id, p);
        }
        for (const p of newest.values()) {
          const have = installed.get(p.id) ?? null;
          entries.push({
            sourceId: source.id,
            sourceName: source.name,
            id: p.id,
            version: p.version,
            name: p.name ?? p.id,
            description: p.description ?? '',
            installedVersion: have,
            newer: have !== null && compareVersions(p.version, have) > 0,
            suggested: suggested.has(p.id),
          });
        }
      }
      entries.sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.name.localeCompare(b.name));
      return ok({ entries, problems });
    },
  };
}
