import { errors, type DomainError } from '../domain/errors';
import type { CommandSpec } from '../domain/palette';
import type { Project } from '../domain/project';
import {
  type CommandOverride,
  emptyProjectConfig,
  type PaletteRef,
  ProjectConfig,
  serializeProjectConfig,
} from '../domain/project-config';
import { err, ok, type Result } from '../domain/result';
import type { ConfigFileState } from '../ports/host-folder';
import type { CoreDeps } from './deps';
import { loadInstalled } from './palette-sources';

export type ConfigDrift = 'none' | 'changed' | 'deleted' | 'unsafe';

export function driftOf(project: Project, disk: ConfigFileState): ConfigDrift {
  if (disk.state === 'unsafe') return 'unsafe';
  if (disk.state === 'missing') return project.configHash === null ? 'none' : 'deleted';
  return disk.hash === project.configHash ? 'none' : 'changed';
}

export interface ConfigReview {
  drift: ConfigDrift;
  accepted: ProjectConfig;
  /** What is on disk now, if it parses. */
  proposed: ProjectConfig | null;
  proposedText: string | null;
  proposedHash: string | null;
  issues: { path: string; message: string }[];
  /** Palette changes the proposal would make; `unavailable`: added ones that cannot be loaded, with why. */
  paletteChanges: { added: PaletteRef[]; removed: PaletteRef[]; unavailable: { ref: PaletteRef; reason: string }[] };
  unsafeReason: string | null;
}

/**
 * Writes `.hostbridge/project.json` and the accepted copy together. Every change
 * HostBridge makes goes through `update`, which is refused while the file on
 * disk has unreviewed changes.
 */
export function configWriter(deps: CoreDeps) {
  const now = () => deps.clock.now().toISOString();

  async function save(project: Project, config: ProjectConfig): Promise<Project> {
    const hash = await deps.configStore.write(project.hostPath, serializeProjectConfig(config));
    const next = { ...project, config, configHash: hash };
    await deps.projects.save(next);
    deps.events.publish({ type: 'ProjectConfigChanged', at: now(), projectId: project.id });
    return next;
  }

  async function update(
    projectId: string,
    change: (config: ProjectConfig, project: Project) => Promise<Result<ProjectConfig, DomainError>> | Result<ProjectConfig, DomainError>,
  ): Promise<Result<Project, DomainError>> {
    const project = await deps.projects.get(projectId);
    if (!project) return err(errors.projectNotFound(projectId));
    const disk = await deps.configStore.read(project.hostPath);
    const drift = driftOf(project, disk);
    if (drift === 'unsafe' && disk.state === 'unsafe') return err(errors.configUnsafe(disk.reason));
    if (drift !== 'none') return err(errors.configChanged());
    const next = await change(structuredCopy(project.config), project);
    if (!next.ok) return next;
    const parsed = ProjectConfig.safeParse(next.value);
    if (!parsed.success) {
      return err(errors.configInvalid(parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))));
    }
    return ok(await save(project, parsed.data));
  }

  return { save, update };
}

export function projectConfigUseCases(deps: CoreDeps) {
  const now = () => deps.clock.now().toISOString();
  const { save, update } = configWriter(deps);

  return {
    async reviewConfig(projectId: string): Promise<Result<ConfigReview, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const disk = await deps.configStore.read(project.hostPath);
      const drift = driftOf(project, disk);
      let proposed: ProjectConfig | null = null;
      let issues: { path: string; message: string }[] = [];
      if (disk.state === 'present') {
        try {
          const parsed = ProjectConfig.safeParse(JSON.parse(disk.text));
          if (parsed.success) proposed = parsed.data;
          else issues = parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));
        } catch (e) {
          issues = [{ path: '', message: `Not valid JSON: ${(e as Error).message}` }];
        }
      } else if (disk.state === 'missing') proposed = emptyProjectConfig();
      const key = (r: PaletteRef) => `${r.id}@${r.version}#${r.sha256}`;
      const before = new Set(project.config.palettes.map(key));
      const after = new Set((proposed?.palettes ?? []).map(key));
      const unavailable: { ref: PaletteRef; reason: string }[] = [];
      for (const ref of proposed?.palettes ?? []) {
        if (before.has(key(ref))) continue;
        const loaded = await loadInstalled(deps, ref);
        if (!loaded.ok) unavailable.push({ ref, reason: loaded.error });
      }
      return ok({
        drift,
        accepted: project.config,
        proposed,
        proposedText: disk.state === 'present' ? disk.text : null,
        proposedHash: disk.state === 'present' ? disk.hash : null,
        issues,
        paletteChanges: {
          added: (proposed?.palettes ?? []).filter((r) => !before.has(key(r))),
          removed: project.config.palettes.filter((r) => !after.has(key(r))),
          unavailable,
        },
        unsafeReason: disk.state === 'unsafe' ? disk.reason : null,
      });
    },

    /**
     * Accepts what is on disk (e.g. a teammate's change pulled from git, or the
     * agent's proposal). `expectedHash` binds the decision to the version the user saw.
     */
    async acceptDiskConfig(projectId: string, expectedHash: string | null): Promise<Result<Project, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const disk = await deps.configStore.read(project.hostPath);
      if (disk.state === 'unsafe') return err(errors.configUnsafe(disk.reason));
      const hash = disk.state === 'present' ? disk.hash : null;
      if (hash !== expectedHash) return err(errors.configChanged());
      let config = emptyProjectConfig();
      if (disk.state === 'present') {
        let json: unknown;
        try {
          json = JSON.parse(disk.text);
        } catch (e) {
          return err(errors.configInvalid([{ path: '', message: `Not valid JSON: ${(e as Error).message}` }]));
        }
        const parsed = ProjectConfig.safeParse(json);
        if (!parsed.success) {
          return err(errors.configInvalid(parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))));
        }
        config = parsed.data;
      }
      const next = { ...project, config, configHash: hash };
      await deps.projects.save(next);
      deps.events.publish({ type: 'ProjectConfigChanged', at: now(), projectId });
      return ok(next);
    },

    /** Discards the change on disk by writing the accepted config back. */
    async revertDiskConfig(projectId: string): Promise<Result<Project, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const disk = await deps.configStore.read(project.hostPath);
      if (disk.state === 'unsafe') return err(errors.configUnsafe(disk.reason));
      return ok(await save(project, project.config));
    },

    setCommandOverride(projectId: string, commandId: string, override: CommandOverride | null) {
      return update(projectId, (config) => {
        if (override === null || Object.keys(override).length === 0) delete config.overrides[commandId];
        else config.overrides[commandId] = override;
        return ok(config);
      });
    },

    /** Adds (or replaces) a project command; the spec must already be checked with parseCommandSpec. */
    saveProjectCommand(projectId: string, spec: CommandSpec) {
      return update(projectId, (config) => {
        config.commands = [...config.commands.filter((c) => c.id !== spec.id), spec];
        return ok(config);
      });
    },

    removeProjectCommand(projectId: string, commandId: string) {
      return update(projectId, (config) => {
        config.commands = config.commands.filter((c) => c.id !== commandId);
        delete config.overrides[commandId];
        return ok(config);
      });
    },

    setMcpOptions(projectId: string, options: { commandTools: boolean }) {
      return update(projectId, (config) => {
        config.mcp = { commandTools: options.commandTools };
        return ok(config);
      });
    },
  };
}

const structuredCopy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
