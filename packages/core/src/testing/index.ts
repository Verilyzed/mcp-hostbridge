import type { ApprovalRequest, CommandRun } from '../domain/audit';
import type { CommandRequest } from '../domain/command-request';
import type { MarketplaceSource } from '../domain/marketplace';
import type { GitPort, PushOutcome, RepoInfo, WorktreeInspection } from '../ports/git';
import type { MarketplaceReader, SourceRepository } from '../ports/marketplace';
import type { Project } from '../domain/project';
import type { Sandbox } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';
import type { ConfigFileState, FolderInfo, HostFolderInspector, ProjectConfigStore, ProjectValue, ProjectValueReader } from '../ports/host-folder';
import type { BackgroundProcess, ProcessRunner, ProcessRunOptions, ProcessRunResult, ProcessSupervisor } from '../ports/process-runner';
import type {
  ApprovalRepository,
  CommandRequestRepository,
  CommandRunRepository,
  AppSettingsRepository,
  PaletteStore,
  ProjectRepository,
  SandboxRepository,
  SandboxUpdate,
  WorktreeUpdate,
  WorktreeRepository,
} from '../ports/repositories';
import type { SecretStore } from '../ports/secret-store';
import type { FeatureHealth } from '../domain/host-feature';
import type { GitHubRepo, NewPullRequest, PullRequest, PullRequestCheck, PullRequestPort } from '../ports/pull-requests';
import type { BackgroundTasks, Clock, ContentHasher, IdGenerator, TempFiles, Timers } from '../ports/system';
import type { Palette, ValueProviderId } from '../domain/palette';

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
  async listBySandbox(sandboxId: string) {
    return [...this.rows.values()].filter((w) => w.sandboxId === sandboxId).map(clone);
  }
  async save(worktree: Worktree) {
    const previous = this.rows.get(worktree.id);
    this.rows.set(worktree.id, clone({ ...worktree, git: previous ? previous.git : worktree.git }));
  }
  async update(id: string, fields: WorktreeUpdate) {
    const row = this.rows.get(id);
    if (!row) return;
    const set = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    this.rows.set(id, clone({ ...row, ...set }));
  }
  async delete(id: string) {
    this.rows.delete(id);
  }
}

export class InMemorySandboxes implements SandboxRepository {
  readonly rows = new Map<string, Sandbox>();
  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }
  async listByProject(projectId: string) {
    return [...this.rows.values()].filter((s) => s.projectId === projectId).map(clone);
  }
  async listByState(states: readonly Sandbox['state'][]) {
    return [...this.rows.values()].filter((s) => states.includes(s.state)).map(clone);
  }
  async save(sandbox: Sandbox) {
    this.rows.set(sandbox.id, clone(sandbox));
  }
  async update(id: string, fields: SandboxUpdate) {
    const row = this.rows.get(id);
    if (!row) return;
    const set = Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined));
    this.rows.set(id, clone({ ...row, ...set }));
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
  /** Relative paths per project for stack detection (`a/b/pubspec.yaml`); paths that exist inside projects. */
  entries: Record<string, string[]> = {};
  files = new Set<string>();
  async listTree(path: string, maxDepth: number) {
    return (this.entries[path] ?? []).filter((p) => p.split('/').length <= maxDepth + 1);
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

export class InMemoryPaletteStore implements PaletteStore {
  readonly rows = new Map<string, Palette>();
  async get(sha256: string) {
    const row = this.rows.get(sha256);
    return row ? clone(row) : null;
  }
  async save(sha256: string, palette: Palette) {
    this.rows.set(sha256, clone(palette));
  }
  async retain(keep: ReadonlySet<string>) {
    for (const key of [...this.rows.keys()]) if (!keep.has(key)) this.rows.delete(key);
  }
}

export class InMemoryAppSettings implements AppSettingsRepository {
  readonly values = new Map<string, unknown>();
  async get(key: string) {
    return this.values.has(key) ? clone(this.values.get(key)) : undefined;
  }
  async set(key: string, value: unknown) {
    this.values.set(key, clone(value));
  }
}

/** A background process the test drives: emit output, exit, see what was written. */
export class FakeProcess implements BackgroundProcess {
  readonly written: string[] = [];
  stopped = false;
  #output: ((text: string) => void)[] = [];
  #exit: ((code: number | null) => void)[] = [];
  #exited = false;
  constructor(
    readonly argv: readonly string[],
    readonly opts: { cwd: string; env: Record<string, string> },
  ) {}
  onOutput(handler: (text: string) => void) {
    this.#output.push(handler);
  }
  onExit(handler: (code: number | null) => void) {
    this.#exit.push(handler);
  }
  write(text: string) {
    if (this.#exited) return false;
    this.written.push(text);
    return true;
  }
  async stop() {
    this.stopped = true;
    this.exit(null);
  }
  emit(text: string) {
    for (const h of this.#output) h(text);
  }
  exit(code: number | null) {
    if (this.#exited) return;
    this.#exited = true;
    for (const h of this.#exit) h(code);
  }
}

export class FakeSupervisor implements ProcessSupervisor {
  readonly started: FakeProcess[] = [];
  /** Called with each new process, e.g. to print the ready line right away. */
  onStart: (p: FakeProcess) => void = () => {};
  start(argv: readonly string[], opts: { cwd: string; env: Record<string, string> }) {
    const p = new FakeProcess(argv, opts);
    this.started.push(p);
    void Promise.resolve().then(() => this.onStart(p));
    return p;
  }
}

/** Values per provider and root, set by the test; a root without an entry has none. */
export class FakeProjectValues implements ProjectValueReader {
  readonly values = new Map<string, ProjectValue[]>();
  failWith: string | null = null;
  set(provider: ValueProviderId, root: string, values: ProjectValue[]) {
    this.values.set(`${provider}:${root}`, values);
  }
  async read(provider: ValueProviderId, root: string) {
    if (this.failWith) throw new Error(this.failWith);
    return this.values.get(`${provider}:${root}`) ?? [];
  }
}

/** Deterministic 64-hex digest for tests (not SHA-256; distinct texts give distinct digests in practice). */
export class FakeHasher implements ContentHasher {
  sha256(text: string): string {
    let out = '';
    for (let seed = 0; seed < 8; seed++) {
      let h = 0x811c9dc5 ^ seed;
      for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
      out += (h >>> 0).toString(16).padStart(8, '0');
    }
    return out;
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
  readonly pending = new Map<number, { ms: number; fn: () => void }>();
  #n = 0;
  after(ms: number, fn: () => void) {
    const id = ++this.#n;
    this.pending.set(id, { ms, fn });
    return () => void this.pending.delete(id);
  }
  /** Fires every pending timer, or only those set for exactly `ms`. */
  fire(ms?: number) {
    const due = [...this.pending].filter(([, t]) => ms === undefined || t.ms === ms);
    for (const [id] of due) this.pending.delete(id);
    for (const [, t] of due) t.fn();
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

/** An in-memory git: one repo per registered top folder. */
export class FakeGit implements GitPort {
  readonly repos = new Map<string, { info: RepoInfo; branches: Set<string>; worktrees: Map<string, string> }>();
  /** Remote-tracking branches, e.g. `origin/feature/x`. */
  remoteBranches: { remote: string; branch: string }[] = [];
  readonly calls: string[] = [];
  inspection: WorktreeInspection = { uncommitted: [], untracked: [], unpushed: 0, merged: true, upstream: null, head: 'c'.repeat(40), ahead: 0, behind: 0, sandboxOnly: null };
  remoteUrlValue = 'git@github.com:acme/shop.git';
  failOnce: Partial<Record<'add' | 'remove' | 'deleteBranch' | 'deleteRemote' | 'inspect', string>> = {};

  addRepo(topLevel: string, branches: string[] = ['main']) {
    this.repos.set(topLevel, {
      info: { topLevel, commonDir: `${topLevel}/.git`, defaultBranch: branches[0] ?? 'main' },
      branches: new Set(branches),
      worktrees: new Map(),
    });
  }
  #repo(path: string) {
    const r = this.repos.get(path);
    if (!r) throw new Error(`not a repo: ${path}`);
    return r;
  }
  #fail(op: keyof FakeGit['failOnce']) {
    const m = this.failOnce[op];
    if (m) {
      delete this.failOnce[op];
      throw new Error(m);
    }
  }
  async repoInfo(path: string) {
    return this.repos.get(path)?.info ?? null;
  }
  async branchExists(repo: string, branch: string) {
    return this.#repo(repo).branches.has(branch);
  }
  async worktreeList(repo: string) {
    const r = this.repos.get(repo);
    if (!r) return [];
    return [{ path: repo, branch: r.info.defaultBranch }, ...[...r.worktrees].map(([path, branch]) => ({ path, branch }))];
  }
  async listBranches(repo: string) {
    return { local: [...this.#repo(repo).branches], remote: this.remoteBranches.map((b) => ({ ...b })) };
  }
  async worktreeAdd(
    repo: string,
    path: string,
    branch: string,
    opts: { create: boolean; track?: { remote: string; branch: string }; base?: string },
  ) {
    const how = opts.track
      ? ` (tracks ${opts.track.remote}/${opts.track.branch})`
      : opts.base
        ? ` (new from ${opts.base})`
        : opts.create
          ? ' (new)'
          : '';
    this.calls.push(`add ${path} ${branch}${how}`);
    this.#fail('add');
    const r = this.#repo(repo);
    r.branches.add(branch);
    r.worktrees.set(path, branch);
  }
  async worktreeRemove(repo: string, path: string, opts: { force: boolean }) {
    this.calls.push(`remove ${path}${opts.force ? ' --force' : ''}`);
    this.#fail('remove');
    this.#repo(repo).worktrees.delete(path);
  }
  async worktreePrune(repo: string) {
    this.calls.push(`prune ${repo}`);
  }
  async inspect(_path: string, _branch: string, _default: string | null) {
    this.#fail('inspect');
    return JSON.parse(JSON.stringify(this.inspection)) as WorktreeInspection;
  }
  async commitsOnlyOn(_repo: string, _branch: string) {
    return this.inspection.unpushed;
  }
  async deleteBranch(repo: string, branch: string, opts: { force: boolean }) {
    this.calls.push(`branch -${opts.force ? 'D' : 'd'} ${branch}`);
    this.#fail('deleteBranch');
    this.#repo(repo).branches.delete(branch);
  }
  async checkRemote(_repo: string, remote: string) {
    this.calls.push(`ls-remote ${remote}`);
  }
  async deleteRemoteBranch(_repo: string, remote: string, branch: string) {
    this.calls.push(`push ${remote} --delete ${branch}`);
    this.#fail('deleteRemote');
  }

  // --- isolated worktrees ---
  identityValue = { name: 'Dev', email: 'dev@example.com' };
  /** Commit ids the host repository has. */
  readonly commits = new Set<string>();
  /** What `fetchBundle` returns (the commit the sandbox sent). */
  bundleHead = 'b'.repeat(40);
  pushOutcome: PushOutcome | null = null;
  fetchFails: string | null = null;
  /** sha per remote-tracking ref; defaults to one made from the ref name. */
  readonly refShas = new Map<string, string>();
  readonly hiddenRefs = new Map<string, string>();

  async identity(_repo: string) {
    return { ...this.identityValue };
  }
  async fetchRemote(_repo: string, remote: string) {
    this.calls.push(`fetch ${remote}`);
    if (this.fetchFails) throw new Error(this.fetchFails);
  }
  async listRefs(_repo: string, prefix: string) {
    if (prefix === 'refs/tags/') return [];
    if (prefix === 'refs/remotes/') {
      return this.remoteBranches.map((b) => {
        const ref = `refs/remotes/${b.remote}/${b.branch}`;
        return { ref, sha: this.refShas.get(ref) ?? fakeSha(ref) };
      });
    }
    return [...this.hiddenRefs].filter(([ref]) => ref.startsWith(prefix)).map(([ref, sha]) => ({ ref, sha }));
  }
  async knownCommits(_repo: string, shas: readonly string[]) {
    const known = new Set([...this.commits, ...(await this.listRefs('', 'refs/remotes/')).map((r) => r.sha)]);
    return shas.filter((s) => known.has(s));
  }
  async createBundle(_repo: string, _file: string, refs: readonly string[], exclude: readonly string[]) {
    this.calls.push(`bundle ${refs.length} ref(s) without ${exclude.length}`);
    return refs.length > 0;
  }
  /** Commits treated as reachable from `prefix` (besides the refs listed under it). */
  readonly reachable = new Map<string, Set<string>>();
  /** Prerequisites of the next bundle from a sandbox. */
  bundleBases: string[] = [];
  async reachableFrom(repo: string, sha: string, prefixes: readonly string[]) {
    for (const prefix of prefixes) {
      if (this.reachable.get(prefix)?.has(sha)) return true;
      if ((await this.listRefs(repo, prefix)).some((r) => r.sha === sha)) return true;
    }
    return false;
  }
  async fetchBundle(repo: string, _file: string, from: string, to: string, basesWithin: readonly string[]) {
    for (const base of this.bundleBases) {
      if (!(await this.reachableFrom(repo, base, basesWithin))) throw new Error(`the bundle from the sandbox builds on ${base.slice(0, 12)}, a commit the sandbox was never given`);
    }
    this.calls.push(`fetch-bundle ${from} -> ${to}`);
    this.hiddenRefs.set(to, this.bundleHead);
    this.commits.add(this.bundleHead);
    return this.bundleHead;
  }
  async remoteUrl(_repo: string, _remote: string) {
    return this.remoteUrlValue;
  }
  async pushRef(_repo: string, remote: string, from: string, branch: string, opts: { setUpstream?: boolean } = {}): Promise<PushOutcome> {
    this.calls.push(`push ${remote} ${from.startsWith('refs/') ? from : from.slice(0, 7)}:${branch}${opts.setUpstream ? ' -u' : ''}`);
    const outcome = this.pushOutcome ?? { ok: true as const, sha: from.startsWith('refs/') ? this.bundleHead : from };
    if (outcome.ok) {
      if (!this.remoteBranches.some((b) => b.remote === remote && b.branch === branch)) this.remoteBranches.push({ remote, branch });
      this.refShas.set(`refs/remotes/${remote}/${branch}`, outcome.sha);
    }
    return outcome;
  }
  async deleteRefs(_repo: string, prefix: string) {
    this.calls.push(`delete-refs ${prefix}`);
    for (const ref of [...this.hiddenRefs.keys()]) if (ref.startsWith(prefix)) this.hiddenRefs.delete(ref);
  }
}

/** A stable, valid-looking commit id for a name. */
export function fakeSha(name: string): string {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h.toString(16).padStart(8, '0').repeat(5);
}

/** Temp files that are only names (the fakes never write them). */
export class FakeTempFiles implements TempFiles {
  #n = 0;
  readonly open = new Set<string>();
  async create(label: string) {
    const path = `/tmp/hb-test-${label}-${++this.#n}`;
    this.open.add(path);
    return { path, dispose: async () => void this.open.delete(path) };
  }
}

export class InMemorySources implements SourceRepository {
  readonly rows = new Map<string, MarketplaceSource>();
  async list() {
    return [...this.rows.values()].map(clone);
  }
  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }
  async save(source: MarketplaceSource) {
    this.rows.set(source.id, clone(source));
  }
  async delete(id: string) {
    this.rows.delete(id);
  }
}

/** Files per source location. */
export class FakeMarketplace implements MarketplaceReader {
  readonly files = new Map<string, Record<string, string>>();
  refreshError: string | null = null;
  async refresh(source: MarketplaceSource) {
    if (this.refreshError) throw new Error(this.refreshError);
    if (!this.files.has(source.location)) throw new Error(`${source.location} not found`);
  }
  async readFile(source: MarketplaceSource, path: string) {
    const text = this.files.get(source.location)?.[path];
    if (text === undefined) throw new Error(`no such file ${path}`);
    return text;
  }
  async forget() {}
}

export class InMemorySecrets implements SecretStore {
  readonly rows = new Map<string, string>();
  async get(name: string) {
    return this.rows.get(name) ?? null;
  }
  async set(name: string, value: string) {
    this.rows.set(name, value);
  }
  async delete(name: string) {
    this.rows.delete(name);
  }
}

export class InMemoryRequests implements CommandRequestRepository {
  readonly rows = new Map<string, CommandRequest>();
  async save(request: CommandRequest) {
    this.rows.set(request.id, clone(request));
  }
  async get(id: string) {
    const row = this.rows.get(id);
    return row ? clone(row) : null;
  }
  async listPending() {
    return [...this.rows.values()].filter((r) => r.status === 'pending').map(clone);
  }
  async listByProject(projectId: string, limit: number) {
    return [...this.rows.values()]
      .filter((r) => r.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map(clone);
  }
  async countSince(worktreeId: string, sinceIso: string) {
    return [...this.rows.values()].filter((r) => r.worktreeId === worktreeId && r.createdAt >= sinceIso).length;
  }
}

/** GitHub in memory: pull requests per `owner/name`, newest last. */
export class FakePullRequests implements PullRequestPort {
  readonly prs: (PullRequest & { repo: string })[] = [];
  readonly checksOf = new Map<number, PullRequestCheck[]>();
  readonly calls: string[] = [];
  healthValue: FeatureHealth = { ok: true, detail: 'gh is logged in' };
  async health(host: string) {
    this.calls.push(`health ${host}`);
    return this.healthValue;
  }
  async findForBranch(repo: GitHubRepo, branch: string) {
    const hit = [...this.prs].reverse().find((p) => p.repo === `${repo.owner}/${repo.name}` && p.head === branch);
    return hit ? strip(hit) : null;
  }
  async create(repo: GitHubRepo, pr: NewPullRequest) {
    this.calls.push(`create ${repo.owner}/${repo.name} ${pr.head}->${pr.base}${pr.draft ? ' draft' : ''}: ${pr.title}`);
    const number = this.prs.length + 1;
    const created: PullRequest & { repo: string } = {
      repo: `${repo.owner}/${repo.name}`,
      number,
      url: `https://${repo.host}/${repo.owner}/${repo.name}/pull/${number}`,
      title: pr.title,
      state: 'open',
      draft: pr.draft,
      base: pr.base,
      head: pr.head,
      reviewDecision: null,
      reviews: [],
      comments: [],
    };
    this.prs.push(created);
    return strip(created);
  }
  async checks(_repo: GitHubRepo, number: number) {
    return this.checksOf.get(number) ?? [];
  }
  async comment(_repo: GitHubRepo, number: number, body: string) {
    this.calls.push(`comment #${number}: ${body}`);
    this.prs.find((p) => p.number === number)?.comments.push({ author: 'me', body });
  }
}
const strip = ({ repo: _, ...pr }: PullRequest & { repo: string }): PullRequest => JSON.parse(JSON.stringify(pr));
