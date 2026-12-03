import { parseCommandSpec, type CommandSpec, type ParamSpec, RESERVED_TOOL_NAMES } from '../domain/palette';
import { PROJECT_COMMANDS } from '../domain/project-config';
import type { Project } from '../domain/project';
import { type EffectiveCommand } from '../policy/command-policy';
import type { CoreDeps } from './deps';
import { loadInstalled } from './palette-sources';

export interface ResolvedCommands {
  commands: EffectiveCommand[];
  /** Installed palettes missing from the library, id clashes, … */
  problems: string[];
}

/** The project's commands: installed palettes (accepted config only) with overrides applied. */
export async function resolveCommands(deps: CoreDeps, project: Project): Promise<ResolvedCommands> {
  const commands: EffectiveCommand[] = [];
  const problems: string[] = [];
  const taken = new Map<string, string>();
  for (const ref of project.config.palettes) {
    const loaded = await loadInstalled(deps, ref);
    if (!loaded.ok) {
      problems.push(loaded.error);
      continue;
    }
    const palette = loaded.value;
    for (const spec of palette.commands) {
      if ((RESERVED_TOOL_NAMES as readonly string[]).includes(spec.id)) {
        problems.push(`Command ${spec.id} from ${ref.id} is ignored: HostBridge itself provides ${spec.id}`);
        continue;
      }
      const owner = taken.get(spec.id);
      if (owner) {
        problems.push(`Command ${spec.id} from ${ref.id} is ignored: ${owner} already provides it`);
        continue;
      }
      taken.set(spec.id, ref.id);
      const override = project.config.overrides[spec.id] ?? {};
      commands.push({
        spec: applyOverride(spec, override.approval, override.defaults),
        paletteId: ref.id,
        paletteVersion: ref.version,
        disabled: override.disabled === true,
        requiresOs: palette.requires?.os ?? null,
      });
    }
  }
  project.config.commands.forEach((raw, i) => {
    const checked = parseCommandSpec(raw);
    if (!checked.ok) {
      problems.push(`Project command ${raw.id ?? `#${i + 1}`} is ignored: ${checked.issues.map((x) => `${x.path || 'command'}: ${x.message}`).join('; ')}`);
      return;
    }
    const spec = checked.spec;
    const owner = taken.get(spec.id);
    if (owner) {
      problems.push(`Project command ${spec.id} is ignored: ${owner} already provides it`);
      return;
    }
    taken.set(spec.id, PROJECT_COMMANDS);
    const override = project.config.overrides[spec.id] ?? {};
    commands.push({
      spec: applyOverride(spec, override.approval, override.defaults),
      paletteId: PROJECT_COMMANDS,
      paletteVersion: '-',
      disabled: override.disabled === true,
      requiresOs: null,
    });
  });
  return { commands, problems };
}

function applyOverride(
  spec: CommandSpec,
  approval: CommandSpec['approval'] | undefined,
  defaults: Record<string, string | number | boolean> | undefined,
): CommandSpec {
  const params: Record<string, ParamSpec> = {};
  for (const [name, p] of Object.entries(spec.params)) {
    params[name] = defaults && name in defaults ? { ...p, default: defaults[name] } : p;
  }
  return { ...spec, approval: approval ?? spec.approval, params };
}

/**
 * JSON Schema for a command's params, as shown to the agent. `values`: the
 * allowed values of `valuesFrom` params, read from the worktree.
 */
export function paramsJsonSchema(spec: CommandSpec, values: Readonly<Record<string, string[]>> = {}): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];
  for (const [name, p] of Object.entries(spec.params)) {
    const s: Record<string, unknown> = {};
    if (p.description) s.description = p.description;
    if (p.type === 'path') {
      s.type = 'string';
      s.description = `${p.description ? `${p.description}. ` : ''}Path inside the project, relative or under /workspace`;
    } else s.type = p.type;
    if (p.enum) s.enum = p.enum;
    if (p.valuesFrom) {
      const list = values[name] ?? [];
      if (list.length) s.enum = list;
      else s.description = `${p.description ? `${p.description}. ` : ''}None found in the project (${p.valuesFrom})`;
    }
    if (p.pattern) s.pattern = `^(?:${p.pattern})$`;
    if (p.minimum !== undefined) s.minimum = p.minimum;
    if (p.maximum !== undefined) s.maximum = p.maximum;
    if (p.flag) s.description = `${p.description ? `${p.description}. ` : ''}Adds ${p.flag}`;
    if (p.default !== undefined) s.default = p.default;
    else if (!p.optional && !p.flag) required.push(name);
    properties[name] = s;
  }
  return { type: 'object', properties, required, additionalProperties: false };
}
