import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseJsonc, VsCodeUserSettings } from '../src/adapters/vscode-settings';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'hb-vscode-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const OFF = `{
  // HostBridge: no git credentials for sandbox windows
  "git.terminalAuthentication": false, /* bridge 1 */
  "github.gitAuthentication": false,
  "editor.fontFamily": "Menlo // not a comment",
}`;

describe('VsCodeUserSettings', () => {
  it('counts a bridge as on unless the settings turn it off (VS Code default is on)', async () => {
    const settings = new VsCodeUserSettings(dir);
    expect(await settings.credentialBridgesOn()).toEqual([
      `git.terminalAuthentication is on in the default profile (${join(dir, 'settings.json')})`,
      `github.gitAuthentication is on in the default profile (${join(dir, 'settings.json')})`,
    ]);
    writeFileSync(join(dir, 'settings.json'), OFF);
    expect(await settings.credentialBridgesOn()).toEqual([]);
  });

  const listProfiles = (profiles: unknown[]) => {
    mkdirSync(join(dir, 'globalStorage'), { recursive: true });
    writeFileSync(join(dir, 'globalStorage', 'storage.json'), JSON.stringify({ userDataProfiles: profiles }));
  };

  it('checks the profiles VS Code lists, by name; skips ones sharing the default settings and folders it does not list', async () => {
    writeFileSync(join(dir, 'settings.json'), OFF);
    for (const f of ['abc', 'shared', 'builtin']) mkdirSync(join(dir, 'profiles', f), { recursive: true });
    writeFileSync(join(dir, 'profiles', 'abc', 'settings.json'), '{ "git.terminalAuthentication": false }');
    listProfiles([
      { name: 'Flutter', location: 'abc' },
      { name: 'Shared', location: { $mid: 1, path: '/Users/x/Library/Application Support/Code/User/profiles/shared', scheme: 'file' }, useDefaultFlags: { settings: true } },
    ]);
    expect(await new VsCodeUserSettings(dir).credentialBridgesOn()).toEqual([
      `github.gitAuthentication is on in the profile "Flutter" (${join(dir, 'profiles', 'abc', 'settings.json')})`,
    ]);
  });

  it('checks every profile folder when the list cannot be read (fail closed)', async () => {
    writeFileSync(join(dir, 'settings.json'), OFF);
    mkdirSync(join(dir, 'profiles', 'builtin'), { recursive: true });
    mkdirSync(join(dir, 'globalStorage'), { recursive: true });
    writeFileSync(join(dir, 'globalStorage', 'storage.json'), '{ broken');
    expect((await new VsCodeUserSettings(dir).credentialBridgesOn()).join(' ')).toMatch(/profile folder builtin/);
    // A location that is no folder name: the profiles are not trusted, every folder counts.
    listProfiles([{ name: 'Odd', location: { path: '' } }]);
    expect((await new VsCodeUserSettings(dir).credentialBridgesOn()).join(' ')).toMatch(/profile folder builtin/);
  });

  it('fails closed on a file it cannot parse', async () => {
    writeFileSync(join(dir, 'settings.json'), '{ "git.terminalAuthentication": fals');
    await expect(new VsCodeUserSettings(dir).credentialBridgesOn()).rejects.toThrow(/not valid JSON/);
    expect(() => parseJsonc('[]')).toThrow(/not a settings object/);
    expect(parseJsonc('')).toEqual({});
  });
});
