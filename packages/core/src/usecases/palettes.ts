import { errors, type DomainError } from '../domain/errors';
import { compareVersions } from '../domain/marketplace';
import { diffPalettes, type Palette, type PaletteDiff, PALETTE_SCHEMA_VERSION } from '../domain/palette';
import type { Project } from '../domain/project';
import { FILE_SOURCE, type PaletteRef } from '../domain/project-config';
import { err, ok, type Result } from '../domain/result';
import type { CoreDeps } from './deps';
import { resolveCommands } from './effective-commands';
import { checkPalette, fetchPalette, loadInstalled, readIndex } from './palette-sources';
import { configWriter } from './project-config';

/** What installing would change in a project, shown before the user confirms. */
export interface PalettePreview {
  palette: Palette;
  /** sourceId, or `file`. */
  source: string;
  /** The version of this palette the project has now, if any. */
  installedVersion: string | null;
  diff: PaletteDiff;
  warnings: string[];
}

/** A palette a project has installed, as the Commands section shows it. */
export interface InstalledPalette {
  ref: PaletteRef;
  sourceName: string;
  /** Null when its content cannot be loaded (see `problem`). */
  palette: Palette | null;
  problem: string | null;
}

export interface PaletteUpdate {
  paletteId: string;
  installed: string;
  available: string;
  sourceId: string;
  sourceName: string;
}

/** Things a reviewer should look at twice before installing a palette. */
export function paletteWarnings(palette: Palette): string[] {
  const warnings: string[] = [];
  for (const cmd of palette.commands) {
    for (const [name, p] of Object.entries(cmd.params)) {
      if (p.unconstrained) warnings.push(`${cmd.id}: param ${name} accepts any value`);
      if (p.valuesFrom) warnings.push(`${cmd.id}: runs a ${name} the project defines (${p.valuesFrom}); its content is the project's`);
    }
    if (cmd.approval === 'auto') warnings.push(`${cmd.id}: runs without asking`);
    if (cmd.kind === 'background') warnings.push(`${cmd.id}: keeps running in the background until stopped`);
    if (cmd.env.length) warnings.push(`${cmd.id}: receives host variables ${cmd.env.join(', ')}`);
  }
  return warnings;
}

/**
 * Palettes in projects: preview, install (pinned by content hash), uninstall,
 * updates. There is no library: a palette comes from a marketplace source or a
 * file and goes straight into a project.
 */
export function paletteUseCases(deps: CoreDeps) {
  const { update } = configWriter(deps);

  async function sourceNamed(id: string) {
    if (id === FILE_SOURCE) return 'file';
    return (await deps.sources.get(id))?.name ?? id;
  }

  async function previewFor(project: Project, palette: Palette, source: string): Promise<PalettePreview> {
    const current = project.config.palettes.find((r) => r.id === palette.id);
    const before = current ? await loadInstalled(deps, current) : null;
    return {
      palette,
      source,
      installedVersion: current?.version ?? null,
      diff: diffPalettes(before?.ok ? before.value : null, palette),
      warnings: paletteWarnings(palette),
    };
  }

  async function install(projectId: string, palette: Palette, sha256: string, source: string) {
    let diff: PaletteDiff = diffPalettes(null, palette);
    const r = await update(projectId, async (config) => {
      const current = config.palettes.find((p) => p.id === palette.id);
      if (current) {
        const before = await loadInstalled(deps, current);
        diff = diffPalettes(before.ok ? before.value : null, palette);
      }
      // The same command id from another palette would be ignored at run time; say so now.
      const owners = new Map<string, string>();
      for (const ref of config.palettes.filter((p) => p.id !== palette.id)) {
        const other = await loadInstalled(deps, ref);
        if (other.ok) for (const c of other.value.commands) owners.set(c.id, ref.id);
      }
      for (const c of config.commands) owners.set(c.id, 'the project commands');
      const clash = palette.commands.find((c) => owners.has(c.id));
      if (clash) {
        return err(errors.paletteInvalid([{ path: clash.id, message: `${clash.id} is already provided by ${owners.get(clash.id)}` }]));
      }
      await deps.palettes.save(sha256, palette);
      config.palettes = [...config.palettes.filter((p) => p.id !== palette.id), { id: palette.id, version: palette.version, source, sha256 }];
      return ok(config);
    });
    if (!r.ok) return r;
    await prune();
    return ok({ project: r.value, diff });
  }

  /** Content no project pins any more is dropped. */
  async function prune() {
    const keep = new Set((await deps.projects.list()).flatMap((p) => p.config.palettes.map((r) => r.sha256)));
    await deps.palettes.retain(keep);
  }

  async function loadProject(projectId: string): Promise<Result<Project, DomainError>> {
    const project = await deps.projects.get(projectId);
    return project ? ok(project) : err(errors.projectNotFound(projectId));
  }

  async function fromSource(sourceId: string, id: string, version: string) {
    const source = await deps.sources.get(sourceId);
    if (!source) return err(errors.sourceNotFound(sourceId));
    return fetchPalette(deps, source, id, version);
  }

  return {
    async previewFromSource(projectId: string, sourceId: string, id: string, version: string): Promise<Result<PalettePreview, DomainError>> {
      const project = await loadProject(projectId);
      if (!project.ok) return project;
      const fetched = await fromSource(sourceId, id, version);
      return fetched.ok ? ok(await previewFor(project.value, fetched.value.palette, sourceId)) : fetched;
    },

    async installFromSource(projectId: string, sourceId: string, id: string, version: string) {
      const fetched = await fromSource(sourceId, id, version);
      return fetched.ok ? install(projectId, fetched.value.palette, fetched.value.sha256, sourceId) : fetched;
    },

    /** A single palette file (or URL, clipboard) outside any marketplace. */
    async previewPaletteFile(projectId: string, raw: unknown): Promise<Result<PalettePreview, DomainError>> {
      const project = await loadProject(projectId);
      if (!project.ok) return project;
      const checked = checkPalette(deps, raw);
      return checked.ok ? ok(await previewFor(project.value, checked.value.palette, FILE_SOURCE)) : checked;
    },

    async installPaletteFile(projectId: string, raw: unknown) {
      const checked = checkPalette(deps, raw);
      return checked.ok ? install(projectId, checked.value.palette, checked.value.sha256, FILE_SOURCE) : checked;
    },

    async uninstallPalette(projectId: string, paletteId: string) {
      const r = await update(projectId, async (config) => {
        const ref = config.palettes.find((p) => p.id === paletteId);
        if (!ref) return err(errors.paletteNotFound(paletteId, '*'));
        config.palettes = config.palettes.filter((p) => p.id !== paletteId);
        const palette = await loadInstalled(deps, ref);
        if (palette.ok) for (const cmd of palette.value.commands) delete config.overrides[cmd.id];
        return ok(config);
      });
      if (r.ok) await prune();
      return r;
    },

    async installedPalettes(projectId: string): Promise<Result<InstalledPalette[], DomainError>> {
      const project = await loadProject(projectId);
      if (!project.ok) return project;
      const list: InstalledPalette[] = [];
      for (const ref of project.value.config.palettes) {
        const loaded = await loadInstalled(deps, ref);
        list.push({
          ref,
          sourceName: await sourceNamed(ref.source),
          palette: loaded.ok ? loaded.value : null,
          problem: loaded.ok ? null : loaded.error,
        });
      }
      return ok(list);
    },

    /** Newer versions in the source each palette came from. Offered, never applied. */
    async paletteUpdates(projectId: string): Promise<Result<PaletteUpdate[], DomainError>> {
      const project = await loadProject(projectId);
      if (!project.ok) return project;
      const updates: PaletteUpdate[] = [];
      for (const ref of project.value.config.palettes) {
        if (ref.source === FILE_SOURCE) continue;
        const source = await deps.sources.get(ref.source);
        if (!source?.enabled) continue;
        const index = await readIndex(deps, source);
        if (!index.ok) continue;
        const newest = index.value.palettes
          .filter((p) => p.id === ref.id && compareVersions(p.version, ref.version) > 0)
          .sort((a, b) => compareVersions(b.version, a.version))[0];
        if (newest) updates.push({ paletteId: ref.id, installed: ref.version, available: newest.version, sourceId: source.id, sourceName: source.name });
      }
      return ok(updates);
    },

    /** A project's effective command set (overrides applied) as one palette file. */
    async exportProjectCommands(projectId: string): Promise<Result<Palette, DomainError>> {
      const project = await loadProject(projectId);
      if (!project.ok) return project;
      const { commands } = await resolveCommands(deps, project.value);
      const enabled = commands.filter((c) => !c.disabled);
      if (enabled.length === 0) return err(errors.paletteInvalid([{ path: 'commands', message: 'The project has no enabled commands' }]));
      const p = project.value;
      return ok({
        schemaVersion: PALETTE_SCHEMA_VERSION,
        id: `${p.slug}-commands`.slice(0, 64),
        name: `${p.name} commands`,
        version: '1.0.0',
        description: `Exported from HostBridge project ${p.name}: ${p.config.palettes.map((r) => `${r.id}@${r.version}`).join(', ')}`,
        commands: enabled.map((c) => c.spec),
      });
    },
  };
}
