import { describe, expect, it } from 'vitest';
import { detectStack, diffPalettes, expandExec, type Palette, parsePalette } from '../src';

export const iosPalette = {
  schemaVersion: 2,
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
    expect(issues({ ...iosPalette, schemaVersion: 3 })[0]).toMatch(/newer than this HostBridge supports/);
    expect(issues({ ...iosPalette, schemaVersion: 1 })[0]).toMatch(/older HostBridge; this one reads format 2/);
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

describe('optional params, flags and background commands', () => {
  const test = {
    id: 'flutter_test',
    description: 'tests',
    exec: ['flutter', 'test', '--plain-name={{name}}', '{{coverage}}', '{{target}}'],
    params: {
      name: { type: 'string', pattern: '[ -~]{1,200}', optional: true },
      coverage: { type: 'boolean', flag: '--coverage' },
      target: { type: 'path', optional: true },
    },
  };

  it('leaves out every element of a param without a value; a flag is there only when true', () => {
    expect(issues(withCommand(test))).toEqual([]);
    expect(expandExec(test.exec, {})).toEqual(['flutter', 'test']);
    expect(expandExec(test.exec, { name: 'logs in', coverage: '--coverage', target: '/p/test/a_test.dart' })).toEqual([
      'flutter',
      'test',
      '--plain-name=logs in',
      '--coverage',
      '/p/test/a_test.dart',
    ]);
  });

  it.each([
    [{ ...test, exec: ['flutter', 'test', '--x={{coverage}}', '{{name}}', '{{target}}'] }, /flag: it must be a whole exec element/],
    [{ ...test, params: { ...test.params, name: { type: 'string', flag: '--n' } } }, /flag only applies to boolean/],
    [{ ...test, params: { ...test.params, name: { type: 'string', pattern: 'x', optional: true, default: 'x' } } }, /optional param has no default/],
    [{ ready: 'x' }, /ready only applies to background commands/],
    [{ kind: 'background', ready: '(' }, /ready is not a valid regular expression/],
    [{ kind: 'background', input: { rr: 'two letters' } }, /one letter, digit or \?/],
    [{ params: { scheme: { type: 'string', valuesFrom: 'melos-scripts', enum: ['a'] }, destination: { type: 'string', unconstrained: true } } }, /valuesFrom and enum cannot be combined/],
    [{ params: { scheme: { type: 'string', valuesFrom: 'gradle-tasks' }, destination: { type: 'string', unconstrained: true } } }, /Invalid option/],
  ])('rejects %j', (cmd, message) => {
    expect(issues(withCommand(cmd)).join(' | ')).toMatch(message);
  });

  it('accepts a background command with ready, input keys and a duration, and a project-read value', () => {
    expect(
      issues(withCommand({ kind: 'background', ready: 'Flutter run key commands', input: { r: 'hot reload', R: 'hot restart' }, maxDurationSec: 3600 })),
    ).toEqual([]);
    expect(issues(withCommand({ params: { scheme: { type: 'string', valuesFrom: 'melos-scripts' }, destination: { type: 'string', unconstrained: true } } }))).toEqual([]);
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
    expect(info.suggestedPalettes).toEqual(['ios-dev', 'docker-compose']);
    expect(info.aptPackages).toContain('python3');
  });

  it('finds Flutter and Melos in a monorepo, but not Gradle or Xcode inside a Flutter app', () => {
    const info = detectStack(['.git', 'melos.yaml', 'apps', 'apps/shop', 'apps/shop/pubspec.yaml', 'apps/shop/android', 'apps/shop/android/build.gradle', 'apps/shop/ios/Runner.xcodeproj']);
    expect(info.stacks).toEqual(['flutter', 'melos', 'git']);
    expect(info.suggestedPalettes).toEqual(['flutter', 'android-dev', 'melos']);
    expect(info.aptPackages).toEqual([]);
  });

  it('suggests Melos for a Melos 7 workspace (scripts in pubspec.yaml)', () => {
    expect(detectStack(['pubspec.yaml'], { melosScripts: true }).suggestedPalettes).toContain('melos');
  });
});
