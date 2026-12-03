import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { compilePattern, MarketIndex, parsePalette } from '@hostbridge/core';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config';

/** HostBridge's own marketplace (`marketplace/`): every entry is a valid palette that matches the index. */
const dir = loadConfig({}).marketplaceDir;
const index = MarketIndex.parse(JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')));
const load = (path: string) => JSON.parse(readFileSync(join(dir, path), 'utf8')) as unknown;

describe('HostBridge marketplace', () => {
  it.each(index.palettes.map((e) => [`${e.id}@${e.version}`, e]))('%s is valid and matches the index', (_name, entry) => {
    const r = parsePalette(load(entry.path));
    expect(r.ok ? [] : r.issues).toEqual([]);
    if (r.ok) expect([r.palette.id, r.palette.version, r.palette.name]).toEqual([entry.id, entry.version, entry.name]);
  });

  it('offers flutter_test, hot reload and Melos scripts read from the project', () => {
    const flutter = parsePalette(load('palettes/flutter-2.0.0.json'));
    const melos = parsePalette(load('palettes/melos-1.0.0.json'));
    if (!flutter.ok || !melos.ok) throw new Error('invalid');
    const cmd = (id: string) => flutter.palette.commands.find((c) => c.id === id);
    expect(cmd('flutter_test')).toMatchObject({ kind: 'run', approval: 'ask' });
    expect(cmd('flutter_run')).toMatchObject({ kind: 'background', input: { r: 'hot reload' }, ready: 'Flutter run key commands' });
    expect(cmd('flutter_attach')?.kind).toBe('background');
    expect(melos.palette.commands.find((c) => c.id === 'melos_run')?.params.script).toMatchObject({ valuesFrom: 'melos-scripts' });
    // Every command that runs project code asks first by default.
    for (const id of ['flutter_test', 'flutter_analyze', 'flutter_run', 'flutter_build', 'build_runner']) expect(cmd(id)?.approval).toBe('ask');
  });

  it('only allows local URLs in browser-open', () => {
    const r = parsePalette(load('palettes/browser-open-1.0.0.json'));
    if (!r.ok) throw new Error('invalid');
    const pattern = compilePattern(r.palette.commands[0]?.params.url?.pattern ?? '');
    expect(pattern.test('http://localhost:3000/app?x=1')).toBe(true);
    expect(pattern.test('http://hb-shop.orb.local:5173/')).toBe(true);
    expect(pattern.test('https://evil.example/phish')).toBe(false);
    expect(pattern.test('file:///etc/passwd')).toBe(false);
  });
});
