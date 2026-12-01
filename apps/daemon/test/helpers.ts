import { DirTempFiles } from '../src/adapters/system';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type CoreDeps, createUseCases, InProcessEventBus } from '@hostbridge/core';
import {
  FakeFolders,
  FakeGit,
  FakeMarketplace,
  FixedClock,
  InMemorySecrets,
  ManualTasks,
  ManualTimers,
  RecordingRunner,
  SequentialIds,
} from '@hostbridge/core/testing';
import { FakeSandboxProvider, type FakeProviderOptions } from '@hostbridge/provider-fake';
import { FileProjectConfigStore, NodeFolderInspector } from '../src/adapters/host-folder';
import { openDatabase } from '../src/adapters/sqlite/db';
import {
  SqliteApprovals,
  SqlitePalettes,
  SqliteProjects,
  SqliteRequests,
  SqliteRuns,
  SqliteSandboxes,
  SqliteSources,
  SqliteWorktrees,
} from '../src/adapters/sqlite/repositories';
import type { ProcessRunner } from '@hostbridge/core';

/** Real SQLite in a temp dir, fake provider, deterministic tasks. Folders: fake unless `realFolders`. */
export async function daemonDeps(
  opts: {
    provider?: FakeProviderOptions;
    realFolders?: boolean;
    runner?: ProcessRunner;
    timers?: CoreDeps['timers'];
    git?: CoreDeps['git'];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'hb-daemon-'));
  const { db, close } = await openDatabase(join(dir, 'test.db'));
  const tasks = new ManualTasks();
  const provider = new FakeSandboxProvider(opts.provider);
  const events = new InProcessEventBus();
  const deps: CoreDeps = {
    projects: new SqliteProjects(db),
    worktrees: new SqliteWorktrees(db),
    sandboxes: new SqliteSandboxes(db),
    palettes: new SqlitePalettes(db),
    runs: new SqliteRuns(db),
    approvals: new SqliteApprovals(db),
    requests: new SqliteRequests(db),
    provider,
    folders: opts.realFolders
      ? new NodeFolderInspector()
      : new FakeFolders({ '/Users/dev/shop': true, '/Users/dev': true }),
    configStore: opts.realFolders ? new FileProjectConfigStore() : new (await import('@hostbridge/core/testing')).FakeConfigStore(),
    runner: opts.runner ?? new RecordingRunner(),
    timers: opts.timers ?? new ManualTimers(),
    git: opts.git ?? new FakeGit(),
    sources: new SqliteSources(db),
    marketplace: new FakeMarketplace(),
    secrets: new InMemorySecrets(),
    events,
    clock: new FixedClock(),
    ids: new SequentialIds(),
    tasks,
    tempFiles: new DirTempFiles(join(dir, 'tmp')),
    settings: {
      sandboxImage: 'ubuntu',
      isolateNetwork: true,
      bundleMaxBytes: 50 * 1024 * 1024,
      githubHosts: ['github.com'],
      guestAgent: '// guest',
      approvalTimeoutMs: 60_000,
      host: { os: process.platform, path: process.env.PATH ?? '/usr/bin:/bin', env: { HOME: dir } },
    },
  };
  return {
    dir,
    deps,
    tasks,
    provider,
    events,
    uc: createUseCases(deps),
    cleanup: () => {
      close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
