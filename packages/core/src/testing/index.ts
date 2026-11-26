import type { ApprovalRequest, CommandRun } from '../domain/audit';
import type { Project } from '../domain/project';
import type { Sandbox } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';
import type { ConfigFileState, FolderInfo, HostFolderInspector, ProjectConfigStore } from '../ports/host-folder';
import type { ProcessRunner, ProcessRunOptions, ProcessRunResult } from '../ports/process-runner';
import type {
  ApprovalRepository,
  CommandRunRepository,
  PaletteRepository,
  ProjectRepository,
  SandboxRepository,
  StoredPalette,
  WorktreeRepository,
} from '../ports/repositories';
import type { BackgroundTasks, Clock, IdGenerator, Timers } from '../ports/system';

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
  /** Entries per folder for stack detection; paths that exist inside projects. */
  entries: Record<string, string[]> = {};
  files = new Set<string>();
  async listEntries(path: string) {
    return this.entries[path] ?? [];
  }
  async resolveInside(root: string, path: string) {
    const parts: string[] = [];
    for (const seg of path.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (!parts.length) return null;
        parts.pop();
      } else parts.push(seg);
    }
    const full = parts.length ? `${root}/${parts.join('/')}` : root;
    return full === root || this.files.has(full) ? full : null;
  }
}

export class FakeConfigStore implements ProjectConfigStore {
  readonly files = new Map<string, string>();
  unsafe = new Map<string, string>();
  async read(root: string): Promise<ConfigFileState> {
    const reason = this.unsafe.get(root);
    if (reason) return { state: 'unsafe', reason };
    const text = this.files.get(root);
    return text === undefined ? { state: 'missing' } : { state: 'present', text, hash: hashOf(text) };
  }
  async write(root: string, text: string) {
    this.files.set(root, text);
    return hashOf(text);
  }
}

/** Not cryptographic; good enough to tell test contents apart. */
export function hashOf(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return `fnv:${(h >>> 0).toString(16)}:${text.length}`;
}

export class InMemoryPalettes implements PaletteRepository {
  readonly rows = new Map<string, StoredPalette>();
  async list() {
    return [...this.rows.values()].map(clone);
  }
  async get(id: string, version: string) {
    const row = this.rows.get(`${id}@${version}`);
    return row ? clone(row) : null;
  }
  async save(entry: StoredPalette) {
    this.rows.set(`${entry.palette.id}@${entry.palette.version}`, clone(entry));
  }
  async delete(id: string, version: string) {
    this.rows.delete(`${id}@${version}`);
  }
}

export class InMemoryRuns implements CommandRunRepository {
  readonly rows = new Map<string, CommandRun>();
  async save(run: CommandRun) {
    this.rows.set(run.id, clone(run));
  }
  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }
  async listByProject(projectId: string, limit: number) {
    return [...this.rows.values()].filter((r) => r.projectId === projectId).reverse().slice(0, limit).map(clone);
  }
  async listByStatus(statuses: readonly CommandRun['status'][]) {
    return [...this.rows.values()].filter((r) => statuses.includes(r.status)).map(clone);
  }
}

export class InMemoryApprovals implements ApprovalRepository {
  readonly rows = new Map<string, ApprovalRequest>();
  async save(request: ApprovalRequest) {
    this.rows.set(request.id, clone(request));
  }
  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }
  async listPending() {
    return [...this.rows.values()].filter((r) => r.status === 'pending').map(clone);
  }
}

/** Timers that only fire when a test calls `fire()`. */
export class ManualTimers implements Timers {
  readonly pending = new Map<number, () => void>();
  #n = 0;
  after(_ms: number, fn: () => void) {
    const id = ++this.#n;
    this.pending.set(id, fn);
    return () => void this.pending.delete(id);
  }
  fire() {
    const fns = [...this.pending.values()];
    this.pending.clear();
    for (const fn of fns) fn();
  }
}

/** Records argv and answers with a scripted result. */
export class RecordingRunner implements ProcessRunner {
  readonly calls: { argv: string[]; opts: ProcessRunOptions }[] = [];
  constructor(public reply: (argv: readonly string[]) => Partial<ProcessRunResult> = () => ({})) {}
  async run(argv: readonly string[], opts: ProcessRunOptions = {}): Promise<ProcessRunResult> {
    this.calls.push({ argv: [...argv], opts });
    return { exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false, ...this.reply(argv) };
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
