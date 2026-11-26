import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileProjectConfigStore, NodeFolderInspector } from '../src/adapters/host-folder';

let dir: string;
let project: string;
let outside: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-fs-'));
  project = join(dir, 'project');
  outside = join(dir, 'outside');
  mkdirSync(project);
  mkdirSync(outside);
  writeFileSync(join(outside, 'secret.txt'), 'secret');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('FileProjectConfigStore', () => {
  const store = new FileProjectConfigStore();

  it('round-trips and hashes the file', async () => {
    expect(await store.read(project)).toEqual({ state: 'missing' });
    const hash = await store.write(project, '{"palettes":[]}\n');
    const read = await store.read(project);
    expect(read).toEqual({ state: 'present', text: '{"palettes":[]}\n', hash });
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('never follows a symlinked .hostbridge folder (agent-planted)', async () => {
    symlinkSync(outside, join(project, '.hostbridge'));
    writeFileSync(join(outside, 'project.json'), '{}');
    expect((await store.read(project)).state).toBe('unsafe');
    await expect(store.write(project, '{}')).rejects.toThrow(/not a plain folder/);
    expect(readFileSync(join(outside, 'project.json'), 'utf8')).toBe('{}');
  });

  it('never reads through a symlinked project.json, and replaces it on write instead of writing through it', async () => {
    mkdirSync(join(project, '.hostbridge'));
    symlinkSync(join(outside, 'secret.txt'), join(project, '.hostbridge', 'project.json'));
    expect((await store.read(project)).state).toBe('unsafe');
    await store.write(project, '{"palettes":[]}\n');
    expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('secret');
    expect((await store.read(project)).state).toBe('present');
  });

  it('refuses huge files', async () => {
    mkdirSync(join(project, '.hostbridge'));
    writeFileSync(join(project, '.hostbridge', 'project.json'), 'x'.repeat(300 * 1024));
    expect((await store.read(project)).state).toBe('unsafe');
  });
});

describe('NodeFolderInspector.resolveInside', () => {
  const folders = new NodeFolderInspector();

  it('resolves paths inside the project', async () => {
    writeFileSync(join(project, 'a.txt'), 'a');
    expect(await folders.resolveInside(project, 'a.txt')).toMatch(/project\/a\.txt$/);
    expect(await folders.resolveInside(project, '.')).toMatch(/project$/);
  });

  it('rejects .. and symlinks that leave the project', async () => {
    symlinkSync(join(outside, 'secret.txt'), join(project, 'link.txt'));
    expect(await folders.resolveInside(project, '../outside/secret.txt')).toBeNull();
    expect(await folders.resolveInside(project, 'link.txt')).toBeNull();
    expect(await folders.resolveInside(project, 'missing.txt')).toBeNull();
  });

  it('lists entries for stack detection', async () => {
    writeFileSync(join(project, 'package.json'), '{}');
    expect(await folders.listEntries(project)).toContain('package.json');
  });
});
