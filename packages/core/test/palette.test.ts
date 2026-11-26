import { describe, expect, it } from 'vitest';
import { detectStack, diffPalettes, expandExec, type Palette, parsePalette } from '../src';

export const iosPalette = {
  schemaVersion: 1,
  id: 'ios-dev',
  name: 'iOS development',
  version: '1.2.0',
  description: 'Build and test Xcode projects on the host',
  requires: { os: ['darwin'], binaries: ['xcodebuild'] },
  commands: [
    {
      id: 'ios_build',
      description: 'Build the app for a simulator',
      exec: ['xcodebuild', '-scheme', '{{scheme}}', '-destination', '{{destination}}', 'build'],
      params: {
        scheme: { type: 'string', pattern: '[A-Za-z0-9_ -]+' },
        destination: { type: 'string', pattern: 'platform=iOS Simulator,name=[A-Za-z0-9 ()-]+', default: 'platform=iOS Simulator,name=iPhone 16' },
      },
      timeoutSec: 900,
      approval: 'auto',
    },
  ],
};

const withCommand = (cmd: Record<string, unknown>) => ({ ...iosPalette, commands: [{ ...iosPalette.commands[0], ...cmd }] });
const issues = (raw: unknown) => {
  const r = parsePalette(raw);
  return r.ok ? [] : r.issues.map((i) => i.message);
};

describe('parsePalette', () => {
  it('accepts the example from the design doc', () => {
    const r = parsePalette(iosPalette);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.palette.commands[0]?.env).toEqual([]);
  });

  it('refuses a newer format version with a clear message', () => {
    expect(issues({ ...iosPalette, schemaVersion: 2 })[0]).toMatch(/newer than this HostBridge supports/);
  });

  it.each([
    [{ exec: ['{{scheme}}', 'build'] }, /program .* cannot contain placeholders/],
    [{ exec: ['bin/tool', '-scheme', '{{scheme}}', '{{destination}}'] }, /bare name or an absolute path/],
    [{ exec: ['xcodebuild', '{{nope}}', '{{scheme}}', '{{destination}}'] }, /Unknown placeholder \{\{nope\}\}/],
    [{ exec: ['xcodebuild', '{{scheme}}'] }, /destination is not used/],
    [{ params: { scheme: { type: 'string' }, destination: { type: 'string', unconstrained: true } } }, /needs enum, pattern/],
    [{ params: { scheme: { type: 'string', pattern: '(' }, destination: { type: 'string', unconstrained: true } } }, /not a valid regular expression/],
    [{ params: { scheme: { type: 'string', enum: ['App'], default: 'Other' }, destination: { type: 'string', unconstrained: true } } }, /default: must be one of/],
    [{ id: 'run_command' }, /reserved/],
    [{ cwd: '../outside' }, /cwd must be a relative path/],
    [{ exec: ['xcodebuild', '{{scheme', '{{scheme}}', '{{destination}}'] }, /Unbalanced/],
  ])('rejects %j', (cmd, message) => {
    expect(issues(withCommand(cmd)).join('\n')).toMatch(message);
  });

  it('rejects duplicate command ids', () => {
    const cmd = iosPalette.commands[0];
    expect(issues({ ...iosPalette, commands: [cmd, cmd] }).join()).toMatch(/Duplicate command id/);
  });

  it('allows an explicitly unconstrained string', () => {
    expect(issues(withCommand({ params: { scheme: { type: 'string', unconstrained: true }, destination: { type: 'string', enum: ['a'] } } }))).toEqual([]);
  });
});

describe('expandExec', () => {
  it('replaces placeholders inside one argument only, literally', () => {
    expect(expandExec(['tool', '--scheme={{s}}', '{{s}}'], { s: 'a b; rm -rf ~' })).toEqual([
      'tool',
      '--scheme=a b; rm -rf ~',
      'a b; rm -rf ~',
    ]);
  });
});

describe('diffPalettes', () => {
  it('flags exec and approval changes for re-approval', () => {
    const before = parsePalette(iosPalette);
    const after = parsePalette({
      ...withCommand({ approval: 'ask' }),
      version: '1.3.0',
      commands: [
        { ...iosPalette.commands[0], approval: 'ask' },
        { id: 'ios_clean', description: 'Clean', exec: ['xcodebuild', 'clean'] },
      ],
    });
    if (!before.ok || !after.ok) throw new Error('fixture');
    const diff = diffPalettes(before.palette as Palette, after.palette as Palette);
    expect(diff.added).toEqual(['ios_clean']);
    expect(diff.changed).toEqual([{ id: 'ios_build', fields: ['approval'], needsReapproval: true }]);
  });
});

describe('detectStack', () => {
  it('suggests palettes and packages from top-level files', () => {
    const info = detectStack(['package.json', 'compose.yaml', '.git', 'App.xcodeproj', 'pyproject.toml']);
    expect(info.stacks).toEqual(['node', 'python', 'xcode', 'docker-compose', 'git']);
    expect(info.suggestedPalettes).toEqual(['ios-dev', 'docker-compose', 'git-host']);
    expect(info.aptPackages).toContain('python3');
  });
});
