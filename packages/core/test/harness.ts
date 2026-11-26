import { FakeSandboxProvider, type FakeProviderOptions } from '@hostbridge/provider-fake';
import { type CoreDeps, createUseCases, type DomainEvent, InProcessEventBus } from '../src';
import {
  FakeFolders,
  FixedClock,
  InMemoryProjects,
  InMemorySandboxes,
  InMemoryWorktrees,
  ManualTasks,
  SequentialIds,
} from '../src/testing';

export function harness(opts: { provider?: FakeProviderOptions; folders?: Record<string, string | true> } = {}) {
  const provider = new FakeSandboxProvider(opts.provider);
  const events = new InProcessEventBus();
  const seen: DomainEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const tasks = new ManualTasks();
  const deps: CoreDeps = {
    projects: new InMemoryProjects(),
    worktrees: new InMemoryWorktrees(),
    sandboxes: new InMemorySandboxes(),
    provider,
    folders: new FakeFolders(opts.folders ?? { '/Users/dev/shop': true, '/Users/dev/blog': true }),
    events,
    clock: new FixedClock(),
    ids: new SequentialIds(),
    tasks,
    settings: { sandboxImage: 'ubuntu', isolateNetwork: true },
  };
  return { deps, provider, tasks, events: seen, uc: createUseCases(deps) };
}
