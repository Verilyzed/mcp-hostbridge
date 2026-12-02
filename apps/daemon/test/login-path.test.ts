import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loginShellPath, mergePaths, parseLoginPath } from '../src/adapters/login-path';
import { baseEnv, NodeProcessRunner } from '../src/adapters/process-runner';

const dir = mkdtempSync(join(tmpdir(), 'hb-login-path-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A fake login shell: noisy rc output, then runs the -c script with a given PATH. */
function shell(name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe('login shell PATH', () => {
  it('reads PATH between the markers and ignores what rc files print', async () => {
    const sh = shell('zsh', 'echo "Welcome back"; PATH="/Users/dev/flutter/bin:/Users/dev/.pub-cache/bin:/usr/bin:/bin" exec /bin/sh -c "$2"');
    const path = await loginShellPath(new NodeProcessRunner(), { shell: sh, env: baseEnv() });
    expect(path).toBe('/Users/dev/flutter/bin:/Users/dev/.pub-cache/bin:/usr/bin:/bin');
  });

  it('gives null when the shell fails, hangs or is not absolute', { timeout: 10_000 }, async () => {
    const runner = new NodeProcessRunner();
    expect(await loginShellPath(runner, { shell: shell('broken', 'exit 1'), env: baseEnv() })).toBeNull();
    expect(await loginShellPath(runner, { shell: shell('slow', 'exec sleep 30'), env: baseEnv(), timeoutMs: 200 })).toBeNull();
    // A background process from the rc files keeps stdout open after the shell exits.
    const started = Date.now();
    expect(await loginShellPath(runner, { shell: shell('agent', 'sleep 30 & exit 0'), env: baseEnv(), timeoutMs: 200 })).toBeNull();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(await loginShellPath(runner, { shell: 'zsh', env: baseEnv() })).toBeNull();
  });

  it('keeps absolute entries only and merges with the fallback without duplicates', () => {
    expect(parseLoginPath('noise__HB_PATH_START__/a:relative::/b__HB_PATH_END__')).toBe('/a:/b');
    expect(parseLoginPath('__HB_PATH_START____HB_PATH_END__')).toBeNull();
    expect(parseLoginPath('no markers')).toBeNull();
    expect(mergePaths('/flutter/bin:/usr/bin', '/opt/homebrew/bin:/usr/bin:/bin')).toBe('/flutter/bin:/usr/bin:/opt/homebrew/bin:/bin');
    expect(mergePaths(null, '/usr/bin:/bin')).toBe('/usr/bin:/bin');
  });
});
