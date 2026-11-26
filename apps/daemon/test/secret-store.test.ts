import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecordingRunner } from '@hostbridge/core/testing';
import { describe, expect, it } from 'vitest';
import { FileSecretStore, KeychainSecretStore } from '../src/adapters/secret-store';

const SECRET = '{"kind":"oauth","secret":"sk-ant-oat01-top-secret"}';

describe('KeychainSecretStore', () => {
  it('writes through security -i on stdin, never in argv', async () => {
    const runner = new RecordingRunner();
    await new KeychainSecretStore(runner, {}).set('claude-login', SECRET);
    const [call] = runner.calls;
    expect(call?.argv).toEqual(['/usr/bin/security', '-i']);
    const encoded = Buffer.from(SECRET).toString('base64');
    expect(call?.opts.stdin).toBe(`add-generic-password -U -s HostBridge -a claude-login -w ${encoded}\n`);
    expect(JSON.stringify(call?.argv)).not.toContain('top-secret');
  });

  it('reads base64 back, and maps exit 44 to "no item"', async () => {
    const encoded = Buffer.from(SECRET).toString('base64');
    const store = new KeychainSecretStore(new RecordingRunner(() => ({ stdout: `${encoded}\n` })), {});
    expect(await store.get('claude-login')).toBe(SECRET);
    const missing = new KeychainSecretStore(new RecordingRunner(() => ({ exitCode: 44 })), {});
    expect(await missing.get('claude-login')).toBeNull();
    await expect(missing.delete('claude-login')).resolves.toBeUndefined();
  });

  it('fails loudly when security reports an error', async () => {
    const store = new KeychainSecretStore(new RecordingRunner(() => ({ stderr: 'User interaction is not allowed.' })), {});
    await expect(store.set('claude-login', SECRET)).rejects.toThrow(/Keychain write failed/);
  });

  it('refuses names that could break the command line', async () => {
    const store = new KeychainSecretStore(new RecordingRunner(), {});
    await expect(store.set('x -w y', 'v')).rejects.toThrow(/invalid secret name/);
  });
});

describe('FileSecretStore', () => {
  it('round-trips values in a 0600 file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-secrets-'));
    try {
      const file = join(dir, 'secrets.json');
      const store = new FileSecretStore(file);
      expect(await store.get('claude-login')).toBeNull();
      await store.set('claude-login', SECRET);
      expect(await store.get('claude-login')).toBe(SECRET);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      await store.delete('claude-login');
      expect(await store.get('claude-login')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
