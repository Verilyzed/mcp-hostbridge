import { open } from 'node:fs/promises';
import type { HostFolderInspector, ProjectValue, ProjectValueReader, ValueProviderId } from '@hostbridge/core';

const MAX_FILE = 512 * 1024;
const MAX_DETAIL = 300;
/** Names HostBridge passes on as one argument; anything else in a file is skipped. */
const NAME = /^[A-Za-z0-9_:.-]{1,100}$/;

/**
 * Allowed param values from files in a worktree. Files are opened through the
 * folder inspector, so a symlink cannot point outside the worktree; each is
 * size-capped. Missing files give no values.
 */
export class FileProjectValues implements ProjectValueReader {
  constructor(private readonly folders: HostFolderInspector) {}

  async read(provider: ValueProviderId, root: string): Promise<ProjectValue[]> {
    switch (provider) {
      case 'melos-scripts': {
        // Melos 6 and older: melos.yaml; Melos 7: `melos:` in the root pubspec.yaml.
        const melos = await this.#text(root, 'melos.yaml');
        if (melos !== null) return melosScripts(melos, ['scripts']);
        const pubspec = await this.#text(root, 'pubspec.yaml');
        return pubspec === null ? [] : melosScripts(pubspec, ['melos', 'scripts']);
      }
      case 'npm-scripts': {
        const pkg = await this.#text(root, 'package.json');
        return pkg === null ? [] : npmScripts(pkg);
      }
    }
  }

  async #text(root: string, file: string): Promise<string | null> {
    const path = await this.folders.resolveInside(root, file);
    if (!path) return null;
    const handle = await open(path, 'r');
    try {
      const { size } = await handle.stat();
      if (size > MAX_FILE) throw new Error(`${file} is larger than ${MAX_FILE / 1024} KB`);
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  }
}

export function npmScripts(text: string): ProjectValue[] {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('package.json is not valid JSON');
  }
  const scripts = (json as { scripts?: unknown }).scripts;
  if (!scripts || typeof scripts !== 'object') return [];
  return Object.entries(scripts as Record<string, unknown>)
    .filter(([name, body]) => NAME.test(name) && typeof body === 'string')
    .map(([name, body]) => ({ value: name, detail: short(body as string) }));
}

interface Line {
  indent: number;
  text: string;
}

/**
 * Melos scripts from YAML: the keys under `path` (e.g. `scripts`, or `melos` →
 * `scripts`), each with what it runs. Not a general YAML parser: block
 * mappings and block scalars only, which is how Melos configs are written.
 * A script is `name: command`, or a mapping with `run:` or `exec:` (or `steps:`).
 */
export function melosScripts(text: string, path: readonly string[]): ProjectValue[] {
  const lines: Line[] = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((raw) => ({ indent: raw.length - raw.trimStart().length, text: raw.trim() }));
  const block = findBlock(lines, path);
  if (!block) return [];
  const values: ProjectValue[] = [];
  for (const child of children(lines, block.from, block.to)) {
    if (!NAME.test(child.key)) continue;
    values.push({ value: child.key, detail: scriptDetail(lines, child) });
  }
  return values;
}

interface Entry {
  key: string;
  inline: string;
  /** Line index of the key. */
  at: number;
  indent: number;
  /** End (exclusive) of the lines that belong to this entry. */
  end: number;
}

const KEY = /^(?:"([^"]+)"|'([^']+)'|([^\s"'#:][^#:]*?))\s*:(?:\s+(.*)|\s*)$/;
const meaningful = (l: Line) => l.text !== '' && !l.text.startsWith('#');

/** The entries directly inside lines [from, to): same indent as the first meaningful line. */
function children(lines: Line[], from: number, to: number): Entry[] {
  const first = lines.slice(from, to).find(meaningful);
  if (!first) return [];
  const entries: Entry[] = [];
  for (let i = from; i < to; i++) {
    const line = lines[i] as Line;
    if (!meaningful(line) || line.indent !== first.indent) continue;
    const m = KEY.exec(line.text);
    if (!m) continue;
    let end = i + 1;
    while (end < to && (!meaningful(lines[end] as Line) || (lines[end] as Line).indent > first.indent)) end++;
    entries.push({ key: (m[1] ?? m[2] ?? m[3] ?? '').trim(), inline: stripComment(m[4] ?? ''), at: i, indent: first.indent, end });
  }
  return entries;
}

function findBlock(lines: Line[], path: readonly string[]): { from: number; to: number } | null {
  let from = 0;
  let to = lines.length;
  for (const key of path) {
    const entry = children(lines, from, to).find((e) => e.key === key);
    if (!entry || entry.inline !== '') return null;
    from = entry.at + 1;
    to = entry.end;
  }
  return { from, to };
}

function scriptDetail(lines: Line[], entry: Entry): string | null {
  if (entry.inline !== '') return short(scalar(lines, entry));
  const inner = children(lines, entry.at + 1, entry.end);
  const run = inner.find((e) => e.key === 'run');
  if (run) return short(scalar(lines, run));
  const exec = inner.find((e) => e.key === 'exec');
  if (exec) {
    if (exec.inline !== '') return short(`melos exec -- ${scalar(lines, exec)}`);
    const cmd = children(lines, exec.at + 1, exec.end).find((e) => e.key === 'run');
    return cmd ? short(`melos exec -- ${scalar(lines, cmd)}`) : 'melos exec';
  }
  const steps = inner.find((e) => e.key === 'steps');
  if (steps) {
    const items = lines
      .slice(steps.at + 1, steps.end)
      .filter((l) => meaningful(l) && l.text.startsWith('- '))
      .map((l) => unquote(stripComment(l.text.slice(2))));
    return short(`steps: ${items.join(', ')}`);
  }
  return null;
}

/** An entry's value: inline, or a block scalar (`|`, `>`) on the following lines. */
function scalar(lines: Line[], entry: Entry): string {
  if (/^[|>][+-]?$/.test(entry.inline)) {
    return lines
      .slice(entry.at + 1, entry.end)
      .map((l) => l.text)
      .filter(Boolean)
      .join(entry.inline.startsWith('|') ? '; ' : ' ');
  }
  return unquote(entry.inline);
}

function stripComment(value: string): string {
  // A # starts a comment only outside quotes and after whitespace.
  let quote: string | null = null;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (quote) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || /\s/.test(value[i - 1] ?? ''))) return value.slice(0, i).trim();
  }
  return value.trim();
}

const unquote = (v: string) => (/^(["']).*\1$/.test(v) ? v.slice(1, -1) : v);
const short = (v: string) => {
  const one = v.replace(/\s+/g, ' ').trim();
  return one.length > MAX_DETAIL ? `${one.slice(0, MAX_DETAIL - 1)}…` : one;
};
