import { errors, type DomainError } from '../domain/errors';
import {
  AddSourceInput,
  compareVersions,
  MarketIndex,
  type MarketEntry,
  type MarketplaceSource,
  sourceLocationProblem,
} from '../domain/marketplace';
import { err, ok, type Result } from '../domain/result';
import type { CoreDeps } from './deps';
import { type PalettePreview, paletteUseCases } from './palettes';

export interface PaletteUpdate {
  paletteId: string;
  installed: string;
  available: string;
  /** `library` or the marketplace source's name. */
  from: string;
  sourceId: string | null;
}

export function marketplaceUseCases(deps: CoreDeps) {
  const palettes = paletteUseCases(deps);
  const now = () => deps.clock.now().toISOString();

  async function readIndex(source: MarketplaceSource): Promise<Result<MarketIndex, DomainError>> {
    let text: string;
    try {
      text = await deps.marketplace.readFile(source, 'index.json');
    } catch (e) {
      return err(errors.sourceInvalid(`${source.name}: cannot read index.json: ${(e as Error).message}`));
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (e) {
      return err(errors.sourceInvalid(`${source.name}: index.json is not valid JSON: ${(e as Error).message}`));
    }
    const parsed = MarketIndex.safeParse(json);
    if (!parsed.success) {
      return err(
        errors.sourceInvalid(
          `${source.name}: invalid index.json: ${parsed.error.issues
            .slice(0, 3)
            .map((i) => `${i.path.join('.')}: ${i.message}`)
            .join('; ')}`,
        ),
      );
    }
    return ok(parsed.data);
  }

  async function entries(source: MarketplaceSource): Promise<Result<MarketEntry[], DomainError>> {
    const index = await readIndex(source);
    if (!index.ok) return index;
    const library = await deps.palettes.list();
    return ok(
      index.value.palettes.map((p) => {
        const versions = library.filter((s) => s.palette.id === p.id).map((s) => s.palette.version);
        return {
          sourceId: source.id,
          sourceName: source.name,
          id: p.id,
          version: p.version,
          name: p.name ?? p.id,
          description: p.description ?? '',
          path: p.path,
          inLibrary: versions.includes(p.version),
          newer: versions.length > 0 && versions.every((v) => compareVersions(p.version, v) > 0),
        };
      }),
    );
  }

  async function loadPalette(sourceId: string, id: string, version: string) {
    const source = await deps.sources.get(sourceId);
    if (!source) return err(errors.sourceNotFound(sourceId));
    const index = await readIndex(source);
    if (!index.ok) return index;
    const entry = index.value.palettes.find((p) => p.id === id && p.version === version);
    if (!entry) return err(errors.paletteNotFound(id, version));
    let raw: unknown;
    try {
      raw = JSON.parse(await deps.marketplace.readFile(source, entry.path));
    } catch (e) {
      return err(errors.sourceInvalid(`${source.name}: cannot read ${entry.path}: ${(e as Error).message}`));
    }
    const meta = raw as { id?: unknown; version?: unknown };
    if (meta.id !== id || meta.version !== version) {
      return err(errors.sourceInvalid(`${source.name}: ${entry.path} is ${String(meta.id)}@${String(meta.version)}, index says ${id}@${version}`));
    }
    return ok({ source, raw });
  }

  return {
    listSources: () => deps.sources.list(),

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
        lastRefreshedAt: null,
        lastError: null,
        createdAt: now(),
      };
      await deps.sources.save(source);
      const refreshed = await this.refreshSource(source.id);
      return refreshed.ok ? refreshed : ok({ ...source, lastError: refreshed.error.message });
    },

    async refreshSource(sourceId: string): Promise<Result<MarketplaceSource, DomainError>> {
      const source = await deps.sources.get(sourceId);
      if (!source) return err(errors.sourceNotFound(sourceId));
      let lastError: string | null = null;
      try {
        await deps.marketplace.refresh(source);
        const index = await readIndex(source);
        if (!index.ok) lastError = index.error.message;
      } catch (e) {
        lastError = (e as Error).message;
      }
      const next = { ...source, lastRefreshedAt: now(), lastError };
      await deps.sources.save(next);
      deps.events.publish({ type: 'MarketplaceChanged', at: now(), sourceId });
      return lastError ? err(errors.sourceInvalid(lastError)) : ok(next);
    },

    async removeSource(sourceId: string): Promise<Result<null, DomainError>> {
      const source = await deps.sources.get(sourceId);
      if (!source) return err(errors.sourceNotFound(sourceId));
      await deps.marketplace.forget(source).catch(() => {});
      await deps.sources.delete(sourceId);
      deps.events.publish({ type: 'MarketplaceChanged', at: now(), sourceId });
      return ok(null);
    },

    async browseSource(sourceId: string): Promise<Result<MarketEntry[], DomainError>> {
      const source = await deps.sources.get(sourceId);
      if (!source) return err(errors.sourceNotFound(sourceId));
      return entries(source);
    },

    async previewFromSource(sourceId: string, id: string, version: string): Promise<Result<PalettePreview, DomainError>> {
      const loaded = await loadPalette(sourceId, id, version);
      return loaded.ok ? palettes.previewPalette(loaded.value.raw) : loaded;
    },

    /** Same rules as any import: validated, previewed by the user, immutable once in the library. */
    async importFromSource(sourceId: string, id: string, version: string): Promise<Result<PalettePreview, DomainError>> {
      const loaded = await loadPalette(sourceId, id, version);
      return loaded.ok ? palettes.importPalette(loaded.value.raw, `market:${loaded.value.source.name}`.slice(0, 40)) : loaded;
    },

    /** Newer versions of a project's palettes, in the library or a source. Offered, never applied. */
    async paletteUpdates(projectId: string): Promise<Result<PaletteUpdate[], DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const library = await deps.palettes.list();
      const market: MarketEntry[] = [];
      for (const s of await deps.sources.list()) {
        const e = await entries(s);
        if (e.ok) market.push(...e.value);
      }
      const updates: PaletteUpdate[] = [];
      for (const ref of project.config.palettes) {
        const candidates: { version: string; from: string; sourceId: string | null }[] = [
          ...library.filter((s) => s.palette.id === ref.id).map((s) => ({ version: s.palette.version, from: 'library', sourceId: null })),
          ...market.filter((m) => m.id === ref.id).map((m) => ({ version: m.version, from: m.sourceName, sourceId: m.sourceId })),
        ].filter((c) => compareVersions(c.version, ref.version) > 0);
        candidates.sort((a, b) => compareVersions(b.version, a.version) || (a.sourceId ? 1 : -1));
        const best = candidates[0];
        if (best) updates.push({ paletteId: ref.id, installed: ref.version, available: best.version, from: best.from, sourceId: best.sourceId });
      }
      return ok(updates);
    },
  };
}
