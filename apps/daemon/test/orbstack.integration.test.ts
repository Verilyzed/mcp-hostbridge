import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sandboxProviderContract } from '@hostbridge/provider-contract';
import { OrbStackProvider } from '@hostbridge/provider-orbstack';
import { afterAll, describe, it } from 'vitest';
import { baseEnv, NodeProcessRunner, NodeProcessSpawner } from '../src/adapters/process-runner';

/**
 * The provider contract against real OrbStack, wired exactly like main.ts
 * (same runner, spawner and env), so file stdio and the relay are the shipped
 * code paths. Runs only on the macOS host with `pnpm test:integration`.
 */
const enabled = process.env.HB_INTEGRATION === '1' && process.platform === 'darwin';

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
      provider: new OrbStackProvider(new NodeProcessRunner(), { env: baseEnv(), spawner: new NodeProcessSpawner() }),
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
