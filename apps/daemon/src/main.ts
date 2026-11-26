#!/usr/bin/env -S npx tsx
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { API_VERSION, type CoreDeps, createUseCases, InProcessEventBus, type SandboxProvider } from '@hostbridge/core';
import { FakeSandboxProvider } from '@hostbridge/provider-fake';
import { OrbStackProvider } from '@hostbridge/provider-orbstack';
import pino from 'pino';
import { MacFolderPicker, NodeFolderInspector } from './adapters/host-folder';
import { baseEnv, NodeProcessRunner } from './adapters/process-runner';
import { openDatabase } from './adapters/sqlite/db';
import { SqliteProjects, SqliteSandboxes, SqliteWorktrees } from './adapters/sqlite/repositories';
import { LoggedTasks, randomIds, systemClock } from './adapters/system';
import { loadConfig } from './config';
import { buildApp } from './http/app';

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
  const provider: SandboxProvider =
    config.provider === 'fake'
      ? new FakeSandboxProvider()
      : new OrbStackProvider(runner, { orbctl: config.orbctl, env: baseEnv() });

  const { db, close } = await openDatabase(
    config.provider === 'fake' ? join(config.home, 'hostbridge-fake.db') : join(config.home, 'hostbridge.db'),
  );
  const events = new InProcessEventBus((err, event) => logger.error({ err, event: event.type }, 'event handler failed'));
  const tasks = new LoggedTasks(logger);
  events.subscribe((event) => logger.info({ event }, event.type));

  const deps: CoreDeps = {
    projects: new SqliteProjects(db),
    worktrees: new SqliteWorktrees(db),
    sandboxes: new SqliteSandboxes(db),
    provider,
    folders: new NodeFolderInspector(),
    ...(process.platform === 'darwin' ? { folderPicker: new MacFolderPicker(runner) } : {}),
    events,
    clock: systemClock,
    ids: randomIds,
    tasks,
    settings: { sandboxImage: config.sandboxImage, isolateNetwork: config.isolateNetwork },
  };
  const useCases = createUseCases(deps);

  const recovered = await useCases.recoverInterrupted();
  if (recovered) logger.warn({ recovered }, 'marked interrupted worktrees as failed');

  const sessionToken = randomBytes(32).toString('hex');
  const port = config.port;
  const app = await buildApp({
    useCases,
    events,
    logger,
    webRoot: config.webRoot,
    security: {
      sessionToken,
      allowedHosts: [`127.0.0.1:${port}`, `localhost:${port}`],
      allowedOrigins: [`http://127.0.0.1:${port}`, `http://localhost:${port}`],
    },
  });

  await app.listen({ host: '127.0.0.1', port });

  // Discovery file for the CLI and VS Code extension.
  const discovery = join(config.home, 'daemon.json');
  writeFileSync(
    discovery,
    `${JSON.stringify({ pid: process.pid, port, token: sessionToken, apiVersion: API_VERSION, provider: provider.id, startedAt: new Date().toISOString() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  logger.info({ port, provider: provider.id, home: config.home }, 'daemon started');
  console.log(`HostBridge daemon on http://127.0.0.1:${port} (provider: ${provider.id})`);

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'shutting down');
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
