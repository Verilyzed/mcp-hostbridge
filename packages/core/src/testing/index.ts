import type { Project } from '../domain/project';
import type { Sandbox } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';
import type { FolderInfo, HostFolderInspector } from '../ports/host-folder';
import type { ProjectRepository, SandboxRepository, WorktreeRepository } from '../ports/repositories';
import type { BackgroundTasks, Clock, IdGenerator } from '../ports/system';

/** In-memory fakes for every non-provider port. Used by tests and dev mode. */

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export class InMemoryProjects implements ProjectRepository {
  readonly rows = new Map<string, Project>();
  async list() {
    return [...this.rows.values()].map(clone);
  }
  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }
  async findBySlug(slug: string) {
    const row = [...this.rows.values()].find((p) => p.slug === slug);
    return row ? clone(row) : null;
  }
  async save(project: Project) {
    this.rows.set(project.id, clone(project));
  }
  async delete(id: string) {
    this.rows.delete(id);
  }
}

export class InMemoryWorktrees implements WorktreeRepository {
  readonly rows = new Map<string, Worktree>();
  async listByProject(projectId: string) {
    return [...this.rows.values()].filter((w) => w.projectId === projectId).map(clone);
  }
  async listByState(states: readonly Worktree['state'][]) {
    return [...this.rows.values()].filter((w) => states.includes(w.state)).map(clone);
  }
  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }
  async save(worktree: Worktree) {
    this.rows.set(worktree.id, clone(worktree));
  }
  async delete(id: string) {
    this.rows.delete(id);
  }
}

export class InMemorySandboxes implements SandboxRepository {
  readonly rows = new Map<string, Sandbox>();
  async getByWorktree(worktreeId: string) {
    const row = [...this.rows.values()].find((s) => s.worktreeId === worktreeId);
    return row ? clone(row) : null;
  }
  async save(sandbox: Sandbox) {
    this.rows.set(sandbox.id, clone(sandbox));
  }
  async delete(id: string) {
    this.rows.delete(id);
  }
}

/** A fake host file system: only the listed folders exist. */
export class FakeFolders implements HostFolderInspector {
  constructor(
    readonly folders: Record<string, string | true> = {},
    readonly home = '/Users/dev',
  ) {}
  async inspect(path: string): Promise<FolderInfo> {
    const entry = this.folders[path];
    if (entry === undefined) return { exists: false };
    return { exists: true, isDirectory: true, realPath: entry === true ? path : entry };
  }
  homeDir() {
    return this.home;
  }
}

export class FixedClock implements Clock {
  constructor(public current = new Date('2026-01-01T00:00:00.000Z')) {}
  now() {
    return new Date(this.current);
  }
}

export class SequentialIds implements IdGenerator {
  #n = 0;
  next(prefix: string) {
    return `${prefix}_${String(++this.#n).padStart(6, '0')}`;
  }
}

/** Queues background tasks; they only run when a test calls `idle()`. */
export class ManualTasks implements BackgroundTasks {
  readonly queued: { name: string; task: () => Promise<void> }[] = [];
  readonly failures: unknown[] = [];
  run(name: string, task: () => Promise<void>) {
    this.queued.push({ name, task });
  }
  async idle() {
    for (let next = this.queued.shift(); next; next = this.queued.shift()) {
      await next.task().catch((e) => void this.failures.push(e));
    }
  }
}
