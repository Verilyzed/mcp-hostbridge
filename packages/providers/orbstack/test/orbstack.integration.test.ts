import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProcessRunner } from '@hostbridge/core';
import { sandboxProviderContract } from '@hostbridge/provider-contract';
import { afterAll, describe, it } from 'vitest';
import { OrbStackProvider } from '../src';

// Real OrbStack. Runs only on the macOS host with `pnpm test:integration`.
const enabled = process.env.HB_INTEGRATION === '1' && process.platform === 'darwin';

const runner: ProcessRunner = {
  run: (argv, opts = {}) =>
    new Promise((resolve) => {
      execFile(
        argv[0] as string,
        argv.slice(1),
        { timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          const code = error && typeof error.code === 'number' ? error.code : error ? 1 : 0;
          resolve({ exitCode: code, stdout, stderr, timedOut: Boolean(error?.killed), truncated: false });
        },
      );
    }),
};

if (enabled) {
  let folder: string | undefined;
  afterAll(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
  });
  sandboxProviderContract('orbstack', async () => {
    // Must live under the home folder: OrbStack shares only paths it can see.
    folder = await mkdtemp(join(process.env.HOME ?? tmpdir(), '.hb-contract-'));
    await writeFile(join(folder, 'marker.txt'), 'hostbridge contract\n');
    return {
      provider: new OrbStackProvider(runner),
      hostFolder: folder,
      sandboxName: `hb-contract-${Date.now().toString(36)}`,
      image: 'ubuntu',
    };
  });
} else {
  describe.skip('SandboxProvider contract: orbstack (set HB_INTEGRATION=1 on macOS)', () => {
    it('skipped', () => {});
  });
}
