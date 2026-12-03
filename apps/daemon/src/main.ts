#!/usr/bin/env -S npx tsx
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  API_VERSION,
  type CoreDeps,
  createUseCases,
  GUEST_NODE,
  GUEST_SCRIPT,
  InProcessEventBus,
  type SandboxProvider,
  withRepoLocks,
} from '@hostbridge/core';
import { FakeSandboxProvider } from '@hostbridge/provider-fake';
import { OrbStackProvider } from '@hostbridge/provider-orbstack';
import pino from 'pino';
import { HostGit } from './adapters/git';
import { ProjectRemoteAuth } from './adapters/git-auth';
import { FileProjectConfigStore, MacFolderPicker, NodeFolderInspector } from './adapters/host-folder';
import { loginShellPath, mergePaths } from './adapters/login-path';
import { FsMarketplaceReader } from './adapters/marketplace';
import { FileProjectValues } from './adapters/project-values';
import { VsCodeUserSettings } from './adapters/vscode-settings';
import { notifyApprovals } from './adapters/notifier';
import { baseEnv, NodeProcessRunner, NodeProcessSpawner, NodeProcessSupervisor } from './adapters/process-runner';
import { FileSecretStore, KeychainSecretStore } from './adapters/secret-store';
import { ClaudeSignIn, setupTokenArgv } from './adapters/claude-sign-in';
import { openDatabase } from './adapters/sqlite/db';
import {
  SqliteApprovals,
  SqliteAppSettings,
  SqlitePaletteStore,
  SqliteProjects,
  SqliteRequests,
  SqliteRuns,
  SqliteSandboxes,
  SqliteSources,
  SqliteWorktrees,
} from './adapters/sqlite/repositories';
import { GhPullRequests } from './adapters/github-cli';
import { localSandboxScripts } from './adapters/local-sandbox-scripts';
import { OpenSshConfig } from './adapters/ssh-config';
import { DirTempFiles, LoggedTasks, randomIds, realTimers, sha256Hasher, systemClock } from './adapters/system';
import { loadConfig } from './config';
import { buildApp } from './http/app';
import { RelaySupervisor } from './mcp/relay-supervisor';

/**
 * Composition root: the only place that wires concrete adapters to ports.
 */
async function main() {
  const config = loadConfig();
  mkdirSync(join(config.home, 'logs'), { recursive: true, mode: 0o700 });

  const logger = pino(
    { level: process.env.HB_LOG_LEVEL ?? 'info' },
    config.logToStdout ? pino.destination(1) : pino.destination({ dest: join(config.home, 'logs/daemon.log'), mkdir: true }),
  );

  const runner = new NodeProcessRunner();
  const spawner = new NodeProcessSpawner();
  // Host commands, git and gh find tools where the user's terminal does (launchd's PATH is minimal).
  const loginPath =
    config.commandPathFixed || !process.env.SHELL ? null : await loginShellPath(runner, { shell: process.env.SHELL, env: baseEnv() });
  const commandPath = config.commandPathFixed ? config.commandPath : mergePaths(loginPath, config.commandPath);
  logger.info({ commandPath, from: config.commandPathFixed ? 'HB_COMMAND_PATH' : loginPath ? 'login shell' : 'fallback' }, 'host command PATH');
  const guestPath = createRequire(import.meta.url).resolve('@hostbridge/guest/guest.js');
  const guestAgent = readFileSync(guestPath, 'utf8');
  // Dev-mode socket for the local relay; Unix socket paths must stay short.
  const fakeSocket = [join(config.home, 'fake-mcp.sock'), join(tmpdir(), `hb-fake-${config.port}.sock`)].find(
    (p) => Buffer.byteLength(p) <= 100,
  ) ?? `/tmp/hb-fake-${config.port}.sock`;
  const ghWorkdir = join(config.home, 'gh');
  mkdirSync(ghWorkdir, { recursive: true, mode: 0o700 });
  const fakeSandboxes = join(config.home, 'fake-sandboxes');
  if (config.provider === 'fake') mkdirSync(fakeSandboxes, { recursive: true, mode: 0o700 });
  const provider: SandboxProvider =
    config.provider === 'fake'
      ? // Dev mode: the "sandbox" relay runs locally (see the socket path printed at start).
        new FakeSandboxProvider({
          spawner,
          mapSpawnArgv: (argv) => argv.map((a) => (a === GUEST_NODE ? process.execPath : a === GUEST_SCRIPT ? guestPath : a)),
          spawnEnv: { ...baseEnv(), HB_SOCKET: fakeSocket },
          // Isolated worktrees: the sandbox's git runs for real in a local folder.
          onScript: localSandboxScripts(runner, fakeSandboxes),
        })
      : new OrbStackProvider(runner, { orbctl: config.orbctl, env: baseEnv(), spawner });

  // git on the host needs the user's PATH and SSH agent (remote branch delete); nothing else.
  const hostToolEnv: Record<string, string> = { ...baseEnv(), PATH: commandPath };
  if (process.env.SSH_AUTH_SOCK) hostToolEnv.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;

  const { db, close } = await openDatabase(
    config.provider === 'fake' ? join(config.home, 'hostbridge-fake.db') : join(config.home, 'hostbridge.db'),
  );
  const events = new InProcessEventBus((err, event) => logger.error({ err, event: event.type }, 'event handler failed'));
  const tasks = new LoggedTasks(logger);
  events.subscribe((event) => logger.info({ event }, event.type));

  const projects = new SqliteProjects(db);
  const deps: CoreDeps = {
    projects,
    worktrees: new SqliteWorktrees(db),
    sandboxes: new SqliteSandboxes(db),
    palettes: new SqlitePaletteStore(db),
    appSettings: new SqliteAppSettings(db),
    runs: new SqliteRuns(db),
    approvals: new SqliteApprovals(db),
    requests: new SqliteRequests(db),
    provider,
    folders: new NodeFolderInspector(),
    projectValues: new FileProjectValues(new NodeFolderInspector()),
    configStore: new FileProjectConfigStore(),
    runner,
    supervisor: new NodeProcessSupervisor(),
    timers: realTimers,
    // Ref-writing git calls run one at a time per repository (worktrees of a project share it).
    git: withRepoLocks(new HostGit(runner, hostToolEnv, 'git', {}, new ProjectRemoteAuth(projects, runner, hostToolEnv, config.gh))),
    sources: new SqliteSources(db),
    marketplace: new FsMarketplaceReader(runner, join(config.home, 'marketplaces'), hostToolEnv),
    secrets:
      process.platform === 'darwin'
        ? new KeychainSecretStore(runner, baseEnv())
        : new FileSecretStore(join(config.home, 'secrets.json')),
    ...(provider instanceof OrbStackProvider
      ? { terminal: provider, editor: provider, ssh: new OpenSshConfig(runner, baseEnv()), editorSettings: new VsCodeUserSettings(config.vscodeUserDir) }
      : {}),
    ...(process.platform === 'darwin' ? { folderPicker: new MacFolderPicker(runner) } : {}),
    events,
    clock: systemClock,
    hash: sha256Hasher,
    ids: randomIds,
    tasks,
    tempFiles: new DirTempFiles(join(config.home, 'tmp')),
    // gh needs the user's PATH and HOME (its login lives in ~/.config/gh); it runs in an empty folder.
    pullRequests: new GhPullRequests(runner, { ...baseEnv(), PATH: commandPath }, ghWorkdir, config.gh),
    settings: {
      sandboxImage: config.sandboxImage,
      isolateNetwork: config.isolateNetwork,
      bundleMaxBytes: config.bundleMaxBytes,
      githubHosts: config.githubHosts,
      guestAgent,
      approvalTimeoutMs: config.approvalTimeoutMs,
      host: { os: process.platform, path: commandPath, env: { ...process.env } },
    },
  };
  const useCases = createUseCases(deps);

  const recovered = await useCases.recoverInterrupted();
  if (recovered) logger.warn({ recovered }, 'marked interrupted worktrees as failed');
  const expired = (await useCases.expireStale()) + (await useCases.expireStaleRequests());
  if (expired) logger.warn({ expired }, 'expired approvals left from the last run');
  const builtinSource = await useCases.ensureBuiltinSource(config.marketplaceDir);
  if (builtinSource.lastError) logger.error({ problem: builtinSource.lastError }, 'the HostBridge marketplace cannot be read');
  const supervisor = new RelaySupervisor(useCases, events, logger);

  const sessionToken = randomBytes(32).toString('hex');
  const port = config.port;
  const app = await buildApp({
    useCases,
    events,
    logger,
    webRoot: config.webRoot,
    channels: () => supervisor.statuses(),
    signIn: new ClaudeSignIn({
      argv: setupTokenArgv(process.platform),
      env: { ...baseEnv(), PATH: commandPath },
      save: (secret) => useCases.setClaudeLogin({ secret, kind: 'oauth' }),
    }),
    security: {
      sessionToken,
      allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
      allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
    },
  });

  await app.listen({ host: '127.0.0.1', port });
  await supervisor.start();
  if (process.platform === 'darwin') notifyApprovals(events, runner, `http://127.0.0.1:${port}`);

  // Discovery file for the CLI and VS Code extension.
  const discovery = join(config.home, 'daemon.json');
  writeFileSync(
    discovery,
    `${JSON.stringify({ pid: process.pid, port, token: sessionToken, apiVersion: API_VERSION, provider: provider.id, startedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  logger.info({ port, provider: provider.id, home: config.home }, 'daemon started');
  console.log(`HostBridge daemon on http://127.0.0.1:${port} (provider: ${provider.id})`);
  if (config.provider === 'fake') {
    console.log(`Fake sandboxes: talk to the agent link with HB_SOCKET=${fakeSocket} node packages/guest/guest.js call list_commands`);
  }

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
    supervisor.stop();
    // Background commands (flutter run, watchers) must not outlive HostBridge.
    const stopped = await useCases.stopAllCommands('stopped: HostBridge shut down');
    if (stopped) logger.info({ stopped }, 'stopped background commands');
    await app.close();
    await tasks.drain();
    rmSync(discovery, { force: true });
    close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
