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
  it('counts a bridge as on unless a settings file turns it off (VS Code default is on)', async () => {
    const settings = new VsCodeUserSettings(dir);
    expect(await settings.credentialBridgesOn()).toEqual([
      `git.terminalAuthentication is on in ${join(dir, 'settings.json')}`,
      `github.gitAuthentication is on in ${join(dir, 'settings.json')}`,
    ]);
    writeFileSync(join(dir, 'settings.json'), OFF);
    expect(await settings.credentialBridgesOn()).toEqual([]);
  });

  it('checks every profile, each with its own settings', async () => {
    writeFileSync(join(dir, 'settings.json'), OFF);
    mkdirSync(join(dir, 'profiles', 'abc'), { recursive: true });
    writeFileSync(join(dir, 'profiles', 'abc', 'settings.json'), '{ "git.terminalAuthentication": false }');
    expect(await new VsCodeUserSettings(dir).credentialBridgesOn()).toEqual([`github.gitAuthentication is on in ${join(dir, 'profiles', 'abc', 'settings.json')}`]);
  });

  it('fails closed on a file it cannot parse', async () => {
    writeFileSync(join(dir, 'settings.json'), '{ "git.terminalAuthentication": fals');
    await expect(new VsCodeUserSettings(dir).credentialBridgesOn()).rejects.toThrow(/not valid JSON/);
    expect(() => parseJsonc('[]')).toThrow(/not a settings object/);
    expect(parseJsonc('')).toEqual({});
  });
});
