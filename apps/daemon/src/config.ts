import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultVsCodeUserDir } from './adapters/vscode-settings';

export interface DaemonConfig {
  home: string;
  port: number;
  provider: 'orbstack' | 'fake';
  orbctl: string;
  sandboxImage: string;
  isolateNetwork: boolean;
  logToStdout: boolean;
  webRoot: string;
  /** PATH for host commands: HB_COMMAND_PATH, else the fallback below (main.ts puts the login shell's PATH first). */
  commandPath: string;
  /** True when HB_COMMAND_PATH set it; then the login shell is not asked. */
  commandPathFixed: boolean;
  approvalTimeoutMs: number;
  /** Largest git bundle accepted from an isolated sandbox. */
  bundleMaxBytes: number;
  /** Hosts that count as GitHub for pull requests (GitHub Enterprise: add yours). */
  githubHosts: string[];
  /** The GitHub CLI. */
  gh: string;
  /** VS Code's user settings folder, checked before a sandbox gets a VS Code window. */
  vscodeUserDir: string;
  /** HostBridge's own palette marketplace (`marketplace/` in this repository). */
  marketplaceDir: string;
}

const ORBCTL_CANDIDATES = [
  '/usr/local/bin/orbctl',
  '/opt/homebrew/bin/orbctl',
  join(homedir(), '.orbstack/bin/orbctl'),
  '/Applications/OrbStack.app/Contents/MacOS/bin/orbctl',
];

/** Used when the login shell gives no PATH, and appended to its PATH otherwise. */
export const FALLBACK_COMMAND_PATH = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

const GH_CANDIDATES = ['/opt/homebrew/bin/gh', '/usr/local/bin/gh'];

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
    commandPath: env.HB_COMMAND_PATH ?? FALLBACK_COMMAND_PATH,
    commandPathFixed: env.HB_COMMAND_PATH !== undefined,
    approvalTimeoutMs: Number(env.HB_APPROVAL_TIMEOUT_SEC ?? 600) * 1000,
    bundleMaxBytes: Number(env.HB_BUNDLE_MAX_MB ?? 500) * 1024 * 1024,
    githubHosts: (env.HB_GITHUB_HOSTS ?? 'github.com').split(',').map((h) => h.trim()).filter(Boolean),
    gh: env.HB_GH ?? GH_CANDIDATES.find((p) => existsSync(p)) ?? 'gh',
    vscodeUserDir: resolve(env.HB_VSCODE_USER_DIR ?? defaultVsCodeUserDir(homedir())),
    marketplaceDir: resolve(dirname(fileURLToPath(import.meta.url)), '../../../marketplace'),
  };
}
