import { z } from 'zod';
import { FEATURE_TOOL_NAMES } from './host-feature';

export const PALETTE_SCHEMA_VERSION = 1;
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
  ...FEATURE_TOOL_NAMES,
] as const;

/** Palettes a host feature replaced; still installed ones are ignored with this note. */
export const RETIRED_PALETTES: Readonly<Record<string, string>> = {
  'git-host': 'the Git host feature replaces it (git_fetch and git_push, in both modes)',
};

export const Approval = z.enum(['auto', 'ask', 'deny']);
export type Approval = z.infer<typeof Approval>;

export const ParamValue = z.union([z.string().max(4096), z.number().int(), z.boolean()]);
export type ParamValue = z.infer<typeof ParamValue>;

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
  })
  .strict();
export type ParamSpec = z.infer<typeof ParamSpec>;

export const CommandSpec = z
  .object({
    id: z.string().regex(COMMAND_ID, 'lowercase letters, digits and _; must start with a letter'),
    description: z.string().min(1).max(500),
    /** argv template; `{{param}}` is replaced inside a single element only. */
    exec: z.array(z.string().min(1).max(4096)).min(1).max(100),
    params: z.record(z.string(), ParamSpec).default({}),
    /** Working directory relative to the project root. Default: the root. */
    cwd: z.string().max(1024).optional(),
    /** Host environment variables passed through, on top of PATH, HOME, USER, LANG, TMPDIR. */
    env: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).max(50).default([]),
    timeoutSec: z.number().int().min(1).max(7200).default(300),
    approval: Approval.default('ask'),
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
    if (typeof v === 'number' && v > PALETTE_SCHEMA_VERSION) {
      return {
        ok: false,
        issues: [
          {
            path: 'schemaVersion',
            message: `Palette format ${v} is newer than this HostBridge supports (${PALETTE_SCHEMA_VERSION}); update HostBridge`,
          },
        ],
      };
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
      if (/\{\{|\}\}/.test(el.replace(PLACEHOLDER, ''))) {
        issues.push({ path: at(`exec.${ei}`), message: 'Unbalanced {{ }}' });
      }
      for (const name of placeholders(el)) {
        used.add(name);
        if (!(name in cmd.params)) issues.push({ path: at(`exec.${ei}`), message: `Unknown placeholder {{${name}}}` });
      }
    });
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
  if (spec.type === 'string' && !spec.enum && !spec.pattern && !spec.unconstrained) {
    issues.push('A string param needs enum, pattern, or "unconstrained": true');
  }
  if (spec.type !== 'string' && (spec.enum || spec.pattern || spec.unconstrained)) {
    issues.push('enum, pattern and unconstrained only apply to string params');
  }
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

/** Replaces `{{name}}` in each element; one placeholder never becomes several arguments. */
export function expandExec(exec: readonly string[], values: Record<string, string>): string[] {
  return exec.map((el) => el.replace(PLACEHOLDER, (_, name: string) => values[name.trim()] ?? ''));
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
        needsReapproval: fields.some((f) => f === 'exec' || f === 'approval' || f === 'params' || f === 'env'),
      });
  }
  diff.removed = [...old.keys()];
  return diff;
}
