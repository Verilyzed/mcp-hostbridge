import { FakeSandboxProvider, type FakeProviderOptions } from '@hostbridge/provider-fake';
import { type CoreDeps, createUseCases, type DomainEvent, InProcessEventBus } from '../src';
import {
  FakeConfigStore,
  FakeGit,
  FakePullRequests,
  FakeTempFiles,
  FakeMarketplace,
  InMemorySources,
  FakeFolders,
  FixedClock,
  InMemoryApprovals,
  InMemoryPalettes,
  InMemoryProjects,
  InMemoryRuns,
  InMemoryRequests,
  InMemorySecrets,
  InMemorySandboxes,
  InMemoryWorktrees,
  ManualTasks,
  ManualTimers,
  RecordingRunner,
  SequentialIds,
} from '../src/testing';

export function harness(
  opts: { provider?: FakeProviderOptions; folders?: Record<string, string | true>; guestAgent?: string | null } = {},
) {
  const provider = new FakeSandboxProvider(opts.provider);
  const events = new InProcessEventBus();
  const seen: DomainEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const tasks = new ManualTasks();
  const folders = new FakeFolders(opts.folders ?? { '/Users/dev/shop': true, '/Users/dev/blog': true });
  const configStore = new FakeConfigStore();
  const runner = new RecordingRunner();
  const timers = new ManualTimers();
  const git = new FakeGit();
  const marketplace = new FakeMarketplace();
  const secrets = new InMemorySecrets();
  const tempFiles = new FakeTempFiles();
  const pullRequests = new FakePullRequests();
  const deps: CoreDeps = {
    projects: new InMemoryProjects(),
    worktrees: new InMemoryWorktrees(),
    sandboxes: new InMemorySandboxes(),
    palettes: new InMemoryPalettes(),
    runs: new InMemoryRuns(),
    approvals: new InMemoryApprovals(),
    requests: new InMemoryRequests(),
    provider,
    folders,
    configStore,
    runner,
    timers,
    git,
    sources: new InMemorySources(),
    marketplace,
    secrets,
    terminal: { attachArgv: (ref, cwd, cmd, user) => ['attach', ref.name, cwd, user ?? '-', ...cmd] },
    events,
    clock: new FixedClock(),
    ids: new SequentialIds(),
    tasks,
    tempFiles,
    pullRequests,
    settings: {
      sandboxImage: 'ubuntu',
      isolateNetwork: true,
      bundleMaxBytes: 10 * 1024 * 1024,
      githubHosts: ['github.com'],
      guestAgent: opts.guestAgent === undefined ? '// guest agent' : opts.guestAgent,
      approvalTimeoutMs: 600_000,
      host: { os: 'darwin', path: '/usr/bin:/bin', env: { HOME: '/Users/dev', SECRET_TOKEN: 'x', DOCKER_HOST: 'unix:///d' } },
    },
  };
  return { deps, pullRequests, tempFiles, secrets, provider, tasks, folders, configStore, runner, timers, git, marketplace, events: seen, uc: createUseCases(deps) };
}
