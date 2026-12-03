import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { NodeFolderInspector } from '../src/adapters/host-folder';
import { FileProjectValues, melosScripts, npmScripts } from '../src/adapters/project-values';

const MELOS = `name: shop
packages:
  - packages/**

scripts:
  # Run all tests
  test:
    run: melos exec -- flutter test
    description: Run the tests
  analyze: melos exec -- "flutter analyze ."   # inline
  "gen:l10n":
    exec: flutter gen-l10n
    packageFilters:
      scope: app
  build_all:
    run: |
      melos run gen:l10n
      melos exec -- flutter build apk
  ci:
    steps:
      - analyze
      - test
  "bad name; rm -rf": echo nope
command:
  bootstrap:
    usePubspecOverrides: true
`;

describe('melosScripts', () => {
  it('reads names and what each script runs from melos.yaml', () => {
    expect(melosScripts(MELOS, ['scripts'])).toEqual([
      { value: 'test', detail: 'melos exec -- flutter test' },
      { value: 'analyze', detail: 'melos exec -- "flutter analyze ."' },
      { value: 'gen:l10n', detail: 'melos exec -- flutter gen-l10n' },
      { value: 'build_all', detail: 'melos run gen:l10n; melos exec -- flutter build apk' },
      { value: 'ci', detail: 'steps: analyze, test' },
    ]);
  });

  it('reads Melos 7 scripts from pubspec.yaml, and nothing when there are none', () => {
    const pubspec = `name: shop_workspace
environment:
  sdk: ^3.6.0
workspace:
  - app
melos:
  scripts:
    test: melos exec -- flutter test
dev_dependencies:
  melos: ^7.0.0
`;
    expect(melosScripts(pubspec, ['melos', 'scripts'])).toEqual([{ value: 'test', detail: 'melos exec -- flutter test' }]);
    expect(melosScripts('name: x\n', ['melos', 'scripts'])).toEqual([]);
    expect(melosScripts('melos: ^7.0.0\n', ['melos', 'scripts'])).toEqual([]);
  });
});

describe('npmScripts', () => {
  it('reads package.json scripts and refuses broken JSON', () => {
    expect(npmScripts('{"scripts":{"test":"vitest run","odd name":"x","n":1}}')).toEqual([{ value: 'test', detail: 'vitest run' }]);
    expect(() => npmScripts('{')).toThrow(/not valid JSON/);
  });
});

describe('FileProjectValues', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hb-values-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const values = new FileProjectValues(new NodeFolderInspector());

  it('prefers melos.yaml, falls back to pubspec.yaml, and has nothing without either', async () => {
    const root = join(dir, 'a');
    mkdirSync(root);
    expect(await values.read('melos-scripts', root)).toEqual([]);
    writeFileSync(join(root, 'pubspec.yaml'), 'melos:\n  scripts:\n    lint: dart analyze\n');
    expect((await values.read('melos-scripts', root)).map((v) => v.value)).toEqual(['lint']);
    writeFileSync(join(root, 'melos.yaml'), MELOS);
    expect((await values.read('melos-scripts', root)).map((v) => v.value)).toContain('test');
  });

  it('does not follow a symlink out of the worktree', async () => {
    const root = join(dir, 'b');
    const outside = join(dir, 'outside');
    mkdirSync(root);
    mkdirSync(outside);
    writeFileSync(join(outside, 'package.json'), '{"scripts":{"leak":"x"}}');
    symlinkSync(join(outside, 'package.json'), join(root, 'package.json'));
    expect(await values.read('npm-scripts', root)).toEqual([]);
  });
});
