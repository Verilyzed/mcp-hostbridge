import { FakeSandboxProvider, type FakeProviderOptions } from '@hostbridge/provider-fake';
import { type CoreDeps, createUseCases, type DomainEvent, InProcessEventBus } from '../src';
import {
  FakeConfigStore,
  FakeFolders,
  FixedClock,
  InMemoryApprovals,
  InMemoryPalettes,
  InMemoryProjects,
  InMemoryRuns,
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
  const deps: CoreDeps = {
    projects: new InMemoryProjects(),
    worktrees: new InMemoryWorktrees(),
    sandboxes: new InMemorySandboxes(),
    palettes: new InMemoryPalettes(),
    runs: new InMemoryRuns(),
    approvals: new InMemoryApprovals(),
    provider,
    folders,
    configStore,
    runner,
    timers,
    events,
    clock: new FixedClock(),
    ids: new SequentialIds(),
    tasks,
    settings: {
      sandboxImage: 'ubuntu',
      isolateNetwork: true,
      guestAgent: opts.guestAgent === undefined ? '// guest agent' : opts.guestAgent,
      approvalTimeoutMs: 600_000,
      host: { os: 'darwin', path: '/usr/bin:/bin', env: { HOME: '/Users/dev', SECRET_TOKEN: 'x', DOCKER_HOST: 'unix:///d' } },
    },
  };
  return { deps, provider, tasks, folders, configStore, runner, timers, events: seen, uc: createUseCases(deps) };
}
