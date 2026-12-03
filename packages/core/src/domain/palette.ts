import { z } from 'zod';
import { FEATURE_TOOL_NAMES } from './host-feature';

export const PALETTE_SCHEMA_VERSION = 2;
export const PALETTE_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const COMMAND_ID = /^[a-z][a-z0-9_]{0,63}$/;
export const PARAM_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/;
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

/** MCP tool names HostBridge uses itself; commands cannot take them. */
export const RESERVED_TOOL_NAMES = [
  'list_commands',
  'run_command',
  'get_command_log',
  'get_project_config',
  'request_command',
  'send_command_input',
  'stop_command',
  'list_running_commands',
  ...FEATURE_TOOL_NAMES,
] as const;

export const Approval = z.enum(['auto', 'ask', 'deny']);
export type Approval = z.infer<typeof Approval>;

export const ParamValue = z.union([z.string().max(4096), z.number().int(), z.boolean()]);
export type ParamValue = z.infer<typeof ParamValue>;

/**
 * Where a string param's allowed values come from, read from the worktree when
 * the agent lists or runs the command. A fixed list in HostBridge: a palette
 * can name one, never define one.
 */
export const VALUE_PROVIDERS = ['melos-scripts', 'npm-scripts'] as const;
export const ValueProviderId = z.enum(VALUE_PROVIDERS);
export type ValueProviderId = z.infer<typeof ValueProviderId>;

export const ParamSpec = z
  .object({
    type: z.enum(['string', 'integer', 'boolean', 'path']),
    description: z.string().max(500).optional(),
    enum: z.array(z.string().max(200)).min(1).max(100).optional(),
    pattern: z.string().min(1).max(200).optional(),
    minimum: z.number().int().optional(),
    maximum: z.number().int().optional(),
    default: ParamValue.optional(),
    /** Explicit opt-out from constraining a string; highlighted on import. */
    unconstrained: z.boolean().optional(),
    /** Allowed values read from the project (see VALUE_PROVIDERS). */
    valuesFrom: ValueProviderId.optional(),
    /** May be left out: every exec element using it is then left out too (e.g. `--name={{name}}`). */
    optional: z.boolean().optional(),
    /** Boolean only, alone in its element: true puts this flag there, false leaves the element out. */
    flag: z.string().regex(/^--?[A-Za-z0-9][A-Za-z0-9-]*$/, 'a flag like --coverage').optional(),
  })
  .strict();
export type ParamSpec = z.infer<typeof ParamSpec>;

/** `run` ends with its result; `background` keeps running (flutter run, watchers) until stopped. */
export const CommandKind = z.enum(['run', 'background']);
export type CommandKind = z.infer<typeof CommandKind>;

/** Keys a background command may receive: one letter, digit or `?` each. */
export const INPUT_KEY = /^[A-Za-z0-9?]$/;

export const CommandSpec = z
  .object({
    id: z.string().regex(COMMAND_ID, 'lowercase letters, digits and _; must start with a letter'),
    description: z.string().min(1).max(500),
    kind: CommandKind.default('run'),
    /** argv template; `{{param}}` is replaced inside a single element only. */
    exec: z.array(z.string().min(1).max(4096)).min(1).max(100),
    params: z.record(z.string(), ParamSpec).default({}),
    /** Working directory relative to the project root. Default: the root. */
    cwd: z.string().max(1024).optional(),
    /** Host environment variables passed through, on top of PATH, HOME, USER, LANG, TMPDIR. */
    env: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).max(50).default([]),
    /** `run`: the run's limit. `background`: how long start waits for `ready`. */
    timeoutSec: z.number().int().min(1).max(7200).default(300),
    approval: Approval.default('ask'),
    /** Background: a regex on the output that means "started" (start returns then). */
    ready: z.string().min(1).max(200).optional(),
    /** Background: keys the agent may send, with what each does (e.g. r: hot reload). */
    input: z.record(z.string(), z.string().min(1).max(100)).optional(),
    /** Background: stopped after this long. Default 8 h. */
    maxDurationSec: z.number().int().min(60).max(86_400).optional(),
  })
  .strict();
export type CommandSpec = z.infer<typeof CommandSpec>;

export const Palette = z
  .object({
    schemaVersion: z.literal(PALETTE_SCHEMA_VERSION),
    id: z.string().regex(PALETTE_ID, 'lowercase letters, digits and -'),
    name: z.string().min(1).max(100),
    version: z.string().regex(SEMVER, 'must be semver, e.g. 1.2.0'),
    description: z.string().max(1000).default(''),
    /** One sentence for the agent, added to the MCP instructions while the palette is installed. */
    agentHint: z.string().max(300).optional(),
    requires: z
      .object({
        os: z.array(z.enum(['darwin', 'linux', 'win32'])).optional(),
        binaries: z.array(z.string().max(100)).optional(),
      })
      .strict()
      .optional(),
    commands: z.array(CommandSpec).min(1).max(200),
  })
  .strict();
export type Palette = z.infer<typeof Palette>;

export interface PaletteIssue {
  path: string;
  message: string;
}

/** Placeholder names used in one argv element. */
export function placeholders(element: string): string[] {
  return [...element.matchAll(PLACEHOLDER)].map((m) => (m[1] ?? '').trim());
}

export function compilePattern(pattern: string): RegExp {
  return new RegExp(`^(?:${pattern})$`, 'u');
}

/**
 * Parses and checks a palette file. Besides the schema, enforces the format
 * rules from the design: placeholders only in arguments, every placeholder
 * declared and every param used, strings constrained (enum, pattern or
 * explicit `unconstrained`), defaults valid, ids unique.
 */
export function parsePalette(raw: unknown): { ok: true; palette: Palette } | { ok: false; issues: PaletteIssue[] } {
  if (raw && typeof raw === 'object' && 'schemaVersion' in raw) {
    const v = (raw as { schemaVersion: unknown }).schemaVersion;
    if (typeof v === 'number' && v !== PALETTE_SCHEMA_VERSION) {
      const message =
        v > PALETTE_SCHEMA_VERSION
          ? `Palette format ${v} is newer than this HostBridge supports (${PALETTE_SCHEMA_VERSION}); update HostBridge`
          : `Palette format ${v} is from an older HostBridge; this one reads format ${PALETTE_SCHEMA_VERSION} (set "schemaVersion": ${PALETTE_SCHEMA_VERSION} and check the file)`;
      return { ok: false, issues: [{ path: 'schemaVersion', message }] };
    }
  }
  const parsed = Palette.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  const palette = parsed.data;
  const issues: PaletteIssue[] = [];
  const seen = new Set<string>();

  palette.commands.forEach((cmd, ci) => {
    const at = (p: string) => `commands.${ci}${p ? `.${p}` : ''}`;
    if (seen.has(cmd.id)) issues.push({ path: at('id'), message: `Duplicate command id ${cmd.id}` });
    seen.add(cmd.id);
    if ((RESERVED_TOOL_NAMES as readonly string[]).includes(cmd.id)) {
      issues.push({ path: at('id'), message: `${cmd.id} is reserved by HostBridge` });
    }
    const program = cmd.exec[0] ?? '';
    if (placeholders(program).length) {
      issues.push({ path: at('exec.0'), message: 'The program (first exec element) cannot contain placeholders' });
    }
    if (program.includes('/') && !program.startsWith('/')) {
      issues.push({ path: at('exec.0'), message: 'The program must be a bare name or an absolute path' });
    }
    const used = new Set<string>();
    cmd.exec.forEach((el, ei) => {
      for (const name of placeholders(el)) {
        const flag = cmd.params[name]?.flag;
        if (flag && el.trim() !== `{{${name}}}`) {
          issues.push({ path: at(`exec.${ei}`), message: `{{${name}}} is a flag: it must be a whole exec element` });
        }
      }
      if (/\{\{|\}\}/.test(el.replace(PLACEHOLDER, ''))) {
        issues.push({ path: at(`exec.${ei}`), message: 'Unbalanced {{ }}' });
      }
      for (const name of placeholders(el)) {
        used.add(name);
        if (!(name in cmd.params)) issues.push({ path: at(`exec.${ei}`), message: `Unknown placeholder {{${name}}}` });
      }
    });
    if (cmd.kind === 'run') {
      for (const field of ['ready', 'input', 'maxDurationSec'] as const) {
        if (cmd[field] !== undefined) issues.push({ path: at(field), message: `${field} only applies to background commands` });
      }
    }
    for (const key of Object.keys(cmd.input ?? {})) {
      if (!INPUT_KEY.test(key)) issues.push({ path: at(`input.${key}`), message: 'An input key is one letter, digit or ?' });
    }
    if (cmd.ready !== undefined) {
      try {
        new RegExp(cmd.ready, 'u');
      } catch {
        issues.push({ path: at('ready'), message: 'ready is not a valid regular expression' });
      }
    }
    if (cmd.cwd !== undefined && !isSafeRelative(cmd.cwd)) {
      issues.push({ path: at('cwd'), message: 'cwd must be a relative path inside the project, without ..' });
    }
    for (const [name, spec] of Object.entries(cmd.params)) {
      const pp = at(`params.${name}`);
      if (!PARAM_NAME.test(name)) issues.push({ path: pp, message: 'Param names: lowercase letters, digits and _' });
      if (!used.has(name)) issues.push({ path: pp, message: `Param ${name} is not used in exec` });
      issues.push(...paramSpecIssues(spec).map((message) => ({ path: pp, message })));
    }
  });

  return issues.length ? { ok: false, issues } : { ok: true, palette };
}

/**
 * Checks one command by the same rules as a palette file (used for project
 * commands and command requests). Issue paths are relative to the command.
 */
export function parseCommandSpec(raw: unknown): { ok: true; spec: CommandSpec } | { ok: false; issues: PaletteIssue[] } {
  const r = parsePalette({ schemaVersion: PALETTE_SCHEMA_VERSION, id: 'project', name: 'Project', version: '0.0.0', commands: [raw] });
  if (r.ok) return { ok: true, spec: r.palette.commands[0] as CommandSpec };
  return { ok: false, issues: r.issues.map((i) => ({ ...i, path: i.path.replace(/^commands\.0\.?/, '') })) };
}

function paramSpecIssues(spec: ParamSpec): string[] {
  const issues: string[] = [];
  if (spec.type === 'string' && !spec.enum && !spec.pattern && !spec.valuesFrom && !spec.unconstrained) {
    issues.push('A string param needs enum, pattern, valuesFrom, or "unconstrained": true');
  }
  if (spec.type !== 'string' && (spec.enum || spec.pattern || spec.unconstrained || spec.valuesFrom)) {
    issues.push('enum, pattern, valuesFrom and unconstrained only apply to string params');
  }
  if (spec.valuesFrom && spec.enum) issues.push('valuesFrom and enum cannot be combined');
  if (spec.flag && spec.type !== 'boolean') issues.push('flag only applies to boolean params');
  if (spec.optional && spec.default !== undefined) issues.push('an optional param has no default (it is left out when not given)');
  if (spec.optional && spec.flag) issues.push('a flag is already optional (false leaves it out)');
  if (spec.type !== 'integer' && (spec.minimum !== undefined || spec.maximum !== undefined)) {
    issues.push('minimum and maximum only apply to integer params');
  }
  if (spec.pattern) {
    try {
      compilePattern(spec.pattern);
    } catch {
      issues.push('pattern is not a valid regular expression');
    }
  }
  if (spec.default !== undefined) {
    const problem = valueProblem(spec, spec.default);
    if (problem) issues.push(`default: ${problem}`);
  }
  return issues;
}

/** Why a value does not satisfy a param spec, or null. Path values are only checked syntactically here. */
export function valueProblem(spec: ParamSpec, value: unknown): string | null {
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'integer':
      if (typeof value !== 'number' || !Number.isInteger(value)) return 'must be an integer';
      if (spec.minimum !== undefined && value < spec.minimum) return `must be ≥ ${spec.minimum}`;
      if (spec.maximum !== undefined && value > spec.maximum) return `must be ≤ ${spec.maximum}`;
      return null;
    case 'path':
      if (typeof value !== 'string' || value.length === 0) return 'must be a path';
      return /[\u0000]/.test(value) ? 'contains a NUL byte' : null;
    case 'string': {
      if (typeof value !== 'string') return 'must be a string';
      if (/[\u0000]/.test(value)) return 'contains a NUL byte';
      if (spec.enum && !spec.enum.includes(value)) return `must be one of: ${spec.enum.join(', ')}`;
      if (spec.pattern && !compilePattern(spec.pattern).test(value)) return `must match ${spec.pattern}`;
      return null;
    }
  }
}

export function isSafeRelative(path: string): boolean {
  if (path.startsWith('/') || path.includes('\u0000')) return false;
  return !path.split('/').some((seg) => seg === '..');
}

/**
 * Replaces `{{name}}` in each element; one placeholder never becomes several
 * arguments. An element naming a param without a value (an optional one left
 * out, a flag that is false) is left out as a whole.
 */
export function expandExec(exec: readonly string[], values: Readonly<Record<string, string>>): string[] {
  return exec
    .filter((el) => placeholders(el).every((name) => values[name] !== undefined))
    .map((el) => el.replace(PLACEHOLDER, (_, name: string) => values[name.trim()] ?? ''));
}

export interface CommandChange {
  id: string;
  fields: string[];
  /** exec, approval or params changed: must be approved again before use. */
  needsReapproval: boolean;
}

export interface PaletteDiff {
  added: string[];
  removed: string[];
  changed: CommandChange[];
  unchanged: string[];
}

/** Fields whose change must be approved again: what runs, with what, and how it may be driven. */
const REAPPROVE: readonly (keyof CommandSpec)[] = ['exec', 'approval', 'params', 'env', 'kind', 'input'];

export function diffPalettes(before: Palette | null, after: Palette): PaletteDiff {
  const old = new Map((before?.commands ?? []).map((c) => [c.id, c]));
  const diff: PaletteDiff = { added: [], removed: [], changed: [], unchanged: [] };
  for (const cmd of after.commands) {
    const prev = old.get(cmd.id);
    if (!prev) {
      diff.added.push(cmd.id);
      continue;
    }
    old.delete(cmd.id);
    const fields = (Object.keys({ ...prev, ...cmd }) as (keyof CommandSpec)[]).filter(
      (k) => JSON.stringify(prev[k]) !== JSON.stringify(cmd[k]),
    );
    if (fields.length === 0) diff.unchanged.push(cmd.id);
    else
      diff.changed.push({
        id: cmd.id,
        fields,
        needsReapproval: fields.some((f) => REAPPROVE.includes(f)),
      });
  }
  diff.removed = [...old.keys()];
  return diff;
}
