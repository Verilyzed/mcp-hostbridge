import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DaemonConfig {
  home: string;
  port: number;
  provider: 'orbstack' | 'fake';
  orbctl: string;
  sandboxImage: string;
  isolateNetwork: boolean;
  logToStdout: boolean;
  webRoot: string;
  commandPath: string;
  approvalTimeoutMs: number;
  /** Largest git bundle accepted from an isolated sandbox. */
  bundleMaxBytes: number;
}

const ORBCTL_CANDIDATES = [
  '/usr/local/bin/orbctl',
  '/opt/homebrew/bin/orbctl',
  join(homedir(), '.orbstack/bin/orbctl'),
  '/Applications/OrbStack.app/Contents/MacOS/bin/orbctl',
];

/** Everything configurable comes from HB_* environment variables. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const provider = env.HB_PROVIDER === 'fake' ? 'fake' : 'orbstack';
  return {
    home: resolve(env.HB_HOME ?? join(homedir(), '.hostbridge')),
    port: Number(env.HB_PORT ?? 7420),
    provider,
    orbctl: env.HB_ORBCTL ?? ORBCTL_CANDIDATES.find((p) => existsSync(p)) ?? 'orbctl',
    sandboxImage: env.HB_IMAGE ?? 'ubuntu',
    isolateNetwork: env.HB_ISOLATE_NETWORK !== '0',
    logToStdout: env.HB_LOG === 'stdout',
    webRoot: resolve(dirname(fileURLToPath(import.meta.url)), '../../web/dist'),
    commandPath: env.HB_COMMAND_PATH ?? '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin',
    approvalTimeoutMs: Number(env.HB_APPROVAL_TIMEOUT_SEC ?? 600) * 1000,
    bundleMaxBytes: Number(env.HB_BUNDLE_MAX_MB ?? 500) * 1024 * 1024,
  };
}
