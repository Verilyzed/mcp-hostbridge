/**
 * Phase 0 "done when" check: a sandbox created by HostBridge sees only /workspace.
 *
 * Runs the real AddProject use case against real OrbStack (in-memory storage),
 * prints the isolation report, confirms the right folder is mounted, then removes
 * the sandbox again. Run on the macOS host:
 *
 *   pnpm phase0:check            # uses a throwaway folder in your home
 *   pnpm phase0:check ~/dev/app  # uses an existing project folder (left untouched)
 *   pnpm phase0:check --keep     # keep the sandbox to poke around: orb -m hb-<name>
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { type CoreDeps, createUseCases, InProcessEventBus, WORKSPACE_GUEST_PATH } from '@hostbridge/core';
import {
  FakeConfigStore,
  FakeGit,
  FakeTempFiles,
  FakeMarketplace,
  InMemorySecrets,
  InMemoryRequests,
  InMemorySources,
  InMemoryApprovals,
  InMemoryPaletteStore,
  FakeHasher,
  FakeProjectValues,
  FakeSupervisor,
  InMemoryAppSettings,
  InMemoryProjects,
  InMemoryRuns,
  InMemorySandboxes,
  InMemoryWorktrees,
  ManualTasks,
} from '@hostbridge/core/testing';
import { OrbStackProvider } from '@hostbridge/provider-orbstack';
import { NodeFolderInspector } from '../apps/daemon/src/adapters/host-folder';
import { baseEnv, NodeProcessRunner } from '../apps/daemon/src/adapters/process-runner';
import { randomIds, realTimers, systemClock } from '../apps/daemon/src/adapters/system';
import { loadConfig } from '../apps/daemon/src/config';

const args = process.argv.slice(2);
const keep = args.includes('--keep');
const folderArg = args.find((a) => !a.startsWith('--'));

const tag = randomBytes(3).toString('hex');
const folder = folderArg ? resolve(folderArg) : join(homedir(), `hostbridge-phase0-${tag}`);
const marker = `hostbridge-phase0-${tag}`;
if (!folderArg) {
  mkdirSync(folder);
  writeFileSync(join(folder, 'MARKER'), `${marker}\n`);
}

const config = loadConfig();
const runner = new NodeProcessRunner();
const provider = new OrbStackProvider(runner, { orbctl: config.orbctl, env: baseEnv() });
const tasks = new ManualTasks();
const events = new InProcessEventBus();
events.subscribe((e) => {
  if (e.type === 'WorktreeStateChanged') console.log(`  worktree: ${e.from ?? '-'} -> ${e.to}${e.error ? ` (${e.error})` : ''}`);
  if (e.type === 'SandboxCreated') console.log(`  sandbox created: ${e.sandboxName}`);
});
const deps: CoreDeps = {
  projects: new InMemoryProjects(),
  worktrees: new InMemoryWorktrees(),
  sandboxes: new InMemorySandboxes(),
  palettes: new InMemoryPaletteStore(),
  hash: new FakeHasher(),
  projectValues: new FakeProjectValues(),
  supervisor: new FakeSupervisor(),
  appSettings: new InMemoryAppSettings(),
  runs: new InMemoryRuns(),
  approvals: new InMemoryApprovals(),
  requests: new InMemoryRequests(),
  provider,
  folders: new NodeFolderInspector(),
  configStore: new FakeConfigStore(),
  runner,
  timers: realTimers,
  git: new FakeGit(),
  sources: new InMemorySources(),
  marketplace: new FakeMarketplace(),
  secrets: new InMemorySecrets(),
  events,
  clock: systemClock,
  ids: randomIds,
  tasks,
  tempFiles: new FakeTempFiles(),
  settings: {
    sandboxImage: config.sandboxImage,
    isolateNetwork: config.isolateNetwork,
    bundleMaxBytes: config.bundleMaxBytes,
    githubHosts: config.githubHosts,
    guestAgent: null, // isolation only; phase1:check covers the bootstrap
    approvalTimeoutMs: 60_000,
    host: { os: process.platform, path: config.commandPath, env: {} },
  },
};
const uc = createUseCases(deps);

let pass = false;
let projectId: string | undefined;
try {
  console.log(`HostBridge phase 0 check\n  orbctl: ${config.orbctl}\n  folder: ${folder}`);
  const added = await uc.addProject({ name: `phase0-${folderArg ? basename(folder) : tag}`, hostPath: folder });
  if (!added.ok) throw new Error(added.error.message);
  projectId = added.value.id;
  console.log('  creating isolated machine (first run downloads the image, this can take a minute)…');
  await tasks.idle();

  const view = await uc.getProject(projectId);
  const wt = view.ok ? view.value.worktrees[0] : undefined;
  const report = wt?.sandbox?.isolation;
  console.log('\nIsolation report');
  for (const c of report?.checks ?? []) console.log(`  ${c.ok ? '✓' : '✗'} ${c.detail}`);
  console.log(`  host mounts seen in the sandbox: ${report?.hostMounts.join(', ') || '(none)'}`);

  let markerOk = true;
  if (wt?.sandbox && !folderArg && wt.state === 'ready') {
    const r = await provider.exec(wt.sandbox.ref, ['cat', `${WORKSPACE_GUEST_PATH}/MARKER`]);
    markerOk = r.stdout.trim() === marker;
    console.log(`  ${markerOk ? '✓' : '✗'} ${WORKSPACE_GUEST_PATH} is this project's folder (marker file matches)`);
  }

  pass = wt?.state === 'ready' && report?.ok === true && markerOk;
  if (!pass && wt?.lastError) console.log(`\n  error: ${wt.lastError}`);
  console.log(`\n${pass ? 'PASS' : 'FAIL'}: sandbox ${wt?.sandbox?.ref.name ?? '?'} ${pass ? 'sees only' : 'does not see only'} ${WORKSPACE_GUEST_PATH}`);
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (projectId && keep) {
    console.log('\n--keep: sandbox left running. Remove it with: orb delete -f <name>');
  } else if (projectId) {
    const removed = await uc.removeProject(projectId);
    console.log(removed.ok ? '\nCleaned up: sandbox removed.' : `\nCleanup failed: ${removed.error.message}`);
  }
  if (!folderArg && !keep) rmSync(folder, { recursive: true, force: true });
}
process.exit(pass ? 0 : 1);
