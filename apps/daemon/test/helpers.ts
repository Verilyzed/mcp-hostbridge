import { FsMarketplaceReader } from '../src/adapters/marketplace';
import { FileProjectValues } from '../src/adapters/project-values';
import { baseEnv, NodeProcessRunner, NodeProcessSupervisor } from '../src/adapters/process-runner';
import { DirTempFiles, sha256Hasher } from '../src/adapters/system';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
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
  SqliteAppSettings,
  SqlitePaletteStore,
  SqliteProjects,
  SqliteRequests,
  SqliteRuns,
  SqliteSandboxes,
  SqliteSources,
  SqliteWorktrees,
} from '../src/adapters/sqlite/repositories';
import type { ProcessRunner } from '@hostbridge/core';

/**
 * Where a test's temp folder goes. Tests with real folders add them as projects,
 * and HostBridge refuses system folders: on macOS `tmpdir()` is /private/var/folders,
 * which is one. There the folder goes under a visible folder in the home directory
 * (a hidden one is refused too). `HB_TEST_TMP` overrides both.
 */
export function testTmpRoot(realFolders: boolean): string {
  const root = process.env.HB_TEST_TMP ?? (realFolders && process.platform === 'darwin' ? join(homedir(), 'hostbridge-test-tmp') : tmpdir());
  mkdirSync(root, { recursive: true });
  return root;
}

/** Real SQLite in a temp dir, fake provider, deterministic tasks. Folders: fake unless `realFolders`. */
export async function daemonDeps(
  opts: {
    provider?: FakeProviderOptions;
    realFolders?: boolean;
    runner?: ProcessRunner;
    timers?: CoreDeps['timers'];
    git?: CoreDeps['git'];
    /** Read marketplaces from disk (e.g. HostBridge's own `marketplace/`). */
    realMarketplace?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(testTmpRoot(opts.realFolders === true), 'hb-daemon-'));
  const { db, close } = await openDatabase(join(dir, 'test.db'));
  const tasks = new ManualTasks();
  const provider = new FakeSandboxProvider(opts.provider);
  const events = new InProcessEventBus();
  const deps: CoreDeps = {
    projects: new SqliteProjects(db),
    worktrees: new SqliteWorktrees(db),
    sandboxes: new SqliteSandboxes(db),
    palettes: new SqlitePaletteStore(db),
    appSettings: new SqliteAppSettings(db),
    runs: new SqliteRuns(db),
    approvals: new SqliteApprovals(db),
    requests: new SqliteRequests(db),
    provider,
    projectValues: new FileProjectValues(new NodeFolderInspector()),
    folders: opts.realFolders
      ? new NodeFolderInspector()
      : new FakeFolders({ '/Users/dev/shop': true, '/Users/dev': true }),
    configStore: opts.realFolders ? new FileProjectConfigStore() : new (await import('@hostbridge/core/testing')).FakeConfigStore(),
    runner: opts.runner ?? new RecordingRunner(),
    supervisor: new NodeProcessSupervisor(),
    timers: opts.timers ?? new ManualTimers(),
    git: opts.git ?? new FakeGit(),
    sources: new SqliteSources(db),
    marketplace: opts.realMarketplace ? new FsMarketplaceReader(new NodeProcessRunner(), join(dir, 'marketplaces'), baseEnv()) : new FakeMarketplace(),
    secrets: new InMemorySecrets(),
    events,
    clock: new FixedClock(),
    hash: sha256Hasher,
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
