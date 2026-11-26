import { errors, type DomainError } from '../domain/errors';
import { diffPalettes, type Palette, type PaletteDiff, parsePalette } from '../domain/palette';
import { err, ok, type Result } from '../domain/result';
import type { StoredPalette } from '../ports/repositories';
import type { CoreDeps } from './deps';
import { resolveCommands } from './effective-commands';

export interface PalettePreview {
  palette: Palette;
  /** Compared with the newest version of the same palette already in the library. */
  comparedTo: string | null;
  diff: PaletteDiff;
  warnings: string[];
  /** Same id and version already imported with identical content. */
  alreadyImported: boolean;
}

const compareVersions = (a: string, b: string) => {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
};

/** Things a reviewer should look at twice before enabling a palette. */
export function paletteWarnings(palette: Palette): string[] {
  const warnings: string[] = [];
  for (const cmd of palette.commands) {
    for (const [name, p] of Object.entries(cmd.params)) {
      if (p.unconstrained) warnings.push(`${cmd.id}: param ${name} accepts any value`);
    }
    if (cmd.approval === 'auto') warnings.push(`${cmd.id}: runs without asking`);
    if (cmd.env.length) warnings.push(`${cmd.id}: receives host variables ${cmd.env.join(', ')}`);
  }
  return warnings;
}

export function paletteUseCases(deps: CoreDeps) {
  const now = () => deps.clock.now().toISOString();

  async function preview(raw: unknown): Promise<Result<PalettePreview, DomainError>> {
    const parsed = parsePalette(raw);
    if (!parsed.ok) return err(errors.paletteInvalid(parsed.issues));
    const palette = parsed.palette;
    const versions = (await deps.palettes.list())
      .filter((s) => s.palette.id === palette.id)
      .sort((a, b) => compareVersions(b.palette.version, a.palette.version));
    const same = versions.find((s) => s.palette.version === palette.version);
    const base = same ?? versions[0] ?? null;
    return ok({
      palette,
      comparedTo: base?.palette.version ?? null,
      diff: diffPalettes(base?.palette ?? null, palette),
      warnings: paletteWarnings(palette),
      alreadyImported: same !== undefined && JSON.stringify(same.palette) === JSON.stringify(palette),
    });
  }

  return {
    previewPalette: preview,

    /** Adds a palette version to the library. A version's content never changes once imported. */
    async importPalette(raw: unknown, source: string): Promise<Result<PalettePreview, DomainError>> {
      const p = await preview(raw);
      if (!p.ok) return p;
      const existing = await deps.palettes.get(p.value.palette.id, p.value.palette.version);
      if (existing && !p.value.alreadyImported) {
        return err(
          errors.paletteInvalid([
            {
              path: 'version',
              message: `${p.value.palette.id}@${p.value.palette.version} already exists with different content; bump the version`,
            },
          ]),
        );
      }
      if (!existing) {
        await deps.palettes.save({ palette: p.value.palette, source, importedAt: now() });
        deps.events.publish({ type: 'PaletteLibraryChanged', at: now(), paletteId: p.value.palette.id });
      }
      return p;
    },

    async listPalettes(): Promise<StoredPalette[]> {
      const all = await deps.palettes.list();
      return all.sort(
        (a, b) => a.palette.id.localeCompare(b.palette.id) || compareVersions(b.palette.version, a.palette.version),
      );
    },

    async getPalette(id: string, version: string): Promise<Result<StoredPalette, DomainError>> {
      const stored = await deps.palettes.get(id, version);
      return stored ? ok(stored) : err(errors.paletteNotFound(id, version));
    },

    async removePalette(id: string, version: string): Promise<Result<null, DomainError>> {
      if (!(await deps.palettes.get(id, version))) return err(errors.paletteNotFound(id, version));
      const users = (await deps.projects.list()).filter((p) =>
        p.config.palettes.some((r) => r.id === id && r.version === version),
      );
      if (users.length) return err(errors.paletteInUse(id, users.map((u) => u.id)));
      await deps.palettes.delete(id, version);
      deps.events.publish({ type: 'PaletteLibraryChanged', at: now(), paletteId: id });
      return ok(null);
    },

    /** Built-in starter palettes; added once, never overwritten. */
    async seedBuiltins(palettes: unknown[]): Promise<string[]> {
      const problems: string[] = [];
      for (const raw of palettes) {
        const parsed = parsePalette(raw);
        if (!parsed.ok) {
          problems.push(errors.paletteInvalid(parsed.issues).message);
          continue;
        }
        const { id, version } = parsed.palette;
        if (!(await deps.palettes.get(id, version))) {
          await deps.palettes.save({ palette: parsed.palette, source: 'builtin', importedAt: now() });
        }
      }
      return problems;
    },

    /** A project's effective command set (overrides applied) as one palette file. */
    async exportProjectCommands(projectId: string): Promise<Result<Palette, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const { commands } = await resolveCommands(deps, project);
      const enabled = commands.filter((c) => !c.disabled);
      if (enabled.length === 0) return err(errors.paletteInvalid([{ path: 'commands', message: 'The project has no enabled commands' }]));
      return ok({
        schemaVersion: 1,
        id: `${project.slug}-commands`.slice(0, 64),
        name: `${project.name} commands`,
        version: '1.0.0',
        description: `Exported from HostBridge project ${project.name}: ${project.config.palettes.map((p) => `${p.id}@${p.version}`).join(', ')}`,
        commands: enabled.map((c) => c.spec),
      });
    },
  };
}
