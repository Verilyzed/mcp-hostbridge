import {
  ApprovalRequest,
  type AppSettingsRepository,
  type ApprovalRepository,
  CommandRequest,
  type CommandRequestRepository,
  CommandRun,
  type CommandRunRepository,
  IsolationReport,
  MarketplaceSource,
  type SourceRepository,
  Palette,
  type PaletteStore,
  type Project,
  ProjectConfig,
  StackInfo,
  type ProjectRepository,
  BaseBranch,
  ProvisionStep,
  type Sandbox,
  FeatureSettings,
  GitAuth,
  GitState,
  NO_GIT_AUTH,
  NO_FEATURE_SETTINGS,
  type SandboxRepository,
  type SandboxUpdate,
  type WorktreeUpdate,
  type Worktree,
  type WorktreeRepository,
} from '@hostbridge/core';
import { and, desc, eq, gte, inArray } from 'drizzle-orm';
import type { Db } from './db';
import { appSettings, approvals, commandRequests, commandRuns, marketplaceSources, paletteStore, projects, sandboxes, worktrees } from './schema';

type ProjectRow = typeof projects.$inferSelect;
const emptyStack: StackInfo = { stacks: [], suggestedPalettes: [], aptPackages: [] };
const toProject = (row: ProjectRow): Project => ({
  ...row,
  stack: StackInfo.catch(emptyStack).parse(row.stack),
  // A corrupt stored config falls back to "nothing installed": fail closed.
  config: ProjectConfig.catch(ProjectConfig.parse({})).parse(row.config),
  // Unknown or corrupt settings fall back to the features' defaults.
  features: FeatureSettings.catch(NO_FEATURE_SETTINGS).parse(row.features),
  // Unknown or corrupt: the host's defaults.
  gitAuth: GitAuth.catch(NO_GIT_AUTH).parse(row.gitAuth),
});

export class SqliteProjects implements ProjectRepository {
  constructor(private readonly db: Db) {}
  async list(): Promise<Project[]> {
    return (await this.db.select().from(projects)).map(toProject);
  }
  async get(id: string) {
    const row = (await this.db.select().from(projects).where(eq(projects.id, id)))[0];
    return row ? toProject(row) : null;
  }
  async findBySlug(slug: string) {
    const row = (await this.db.select().from(projects).where(eq(projects.slug, slug)))[0];
    return row ? toProject(row) : null;
  }
  async save(project: Project) {
    await this.db.insert(projects).values(project).onConflictDoUpdate({ target: projects.id, set: project });
  }
  async delete(id: string) {
    await this.db.delete(projects).where(eq(projects.id, id));
  }
}

type WorktreeRow = typeof worktrees.$inferSelect;
const toWorktree = (row: WorktreeRow): Worktree => ({
  ...row,
  hostPath: row.hostPath === '' ? null : row.hostPath,
  baseBranch: BaseBranch.nullable().catch(null).parse(row.baseBranch ?? null),
  completedSteps: ProvisionStep.array().catch([]).parse(row.completedSteps),
  git: row.git == null ? null : GitState.nullable().catch(null).parse(row.git),
});

export class SqliteWorktrees implements WorktreeRepository {
  constructor(private readonly db: Db) {}
  async listByProject(projectId: string) {
    return (await this.db.select().from(worktrees).where(eq(worktrees.projectId, projectId))).map(toWorktree);
  }
  async listByState(states: readonly Worktree['state'][]) {
    return (await this.db.select().from(worktrees).where(inArray(worktrees.state, [...states]))).map(toWorktree);
  }
  async get(id: string) {
    const row = (await this.db.select().from(worktrees).where(eq(worktrees.id, id)))[0];
    return row ? toWorktree(row) : null;
  }
  async listBySandbox(sandboxId: string) {
    return (await this.db.select().from(worktrees).where(eq(worktrees.sandboxId, sandboxId))).map(toWorktree);
  }
  async save(worktree: Worktree) {
    const row = { ...worktree, hostPath: worktree.hostPath ?? '' };
    // `git` is written by `update` only (see WorktreeRepository.save).
    const { git: _git, ...set } = row;
    await this.db.insert(worktrees).values(row).onConflictDoUpdate({ target: worktrees.id, set });
  }
  async update(id: string, fields: WorktreeUpdate) {
    const set: Partial<WorktreeRow> = {};
    if (fields.git !== undefined) set.git = fields.git;
    if (Object.keys(set).length) await this.db.update(worktrees).set(set).where(eq(worktrees.id, id));
  }
  async delete(id: string) {
    await this.db.delete(worktrees).where(eq(worktrees.id, id));
  }
}

type SandboxRow = typeof sandboxes.$inferSelect;
const toSandbox = (row: SandboxRow): Sandbox => ({
  id: row.id,
  projectId: row.projectId,
  mode: row.mode,
  keep: row.keep,
  ref: { providerId: row.providerId, id: row.providerRef, name: row.name },
  guestUser: row.guestUser,
  isolation: row.isolation == null ? null : IsolationReport.nullable().catch(null).parse(row.isolation),
  state: row.state,
  lastError: row.lastError,
  customized: row.customized,
  createdAt: row.createdAt,
});

export class SqliteSandboxes implements SandboxRepository {
  constructor(private readonly db: Db) {}
  async get(id: string) {
    const row = (await this.db.select().from(sandboxes).where(eq(sandboxes.id, id)))[0];
    return row ? toSandbox(row) : null;
  }
  async listByProject(projectId: string) {
    return (await this.db.select().from(sandboxes).where(eq(sandboxes.projectId, projectId))).map(toSandbox);
  }
  async listByState(states: readonly Sandbox['state'][]) {
    return (await this.db.select().from(sandboxes).where(inArray(sandboxes.state, [...states]))).map(toSandbox);
  }
  async save(sandbox: Sandbox) {
    const row: SandboxRow = {
      id: sandbox.id,
      projectId: sandbox.projectId,
      mode: sandbox.mode,
      keep: sandbox.keep,
      providerId: sandbox.ref.providerId,
      providerRef: sandbox.ref.id,
      name: sandbox.ref.name,
      guestUser: sandbox.guestUser,
      isolation: sandbox.isolation,
      state: sandbox.state,
      lastError: sandbox.lastError,
      customized: sandbox.customized,
      createdAt: sandbox.createdAt,
    };
    await this.db.insert(sandboxes).values(row).onConflictDoUpdate({ target: sandboxes.id, set: row });
  }
  async update(id: string, fields: SandboxUpdate) {
    const set: Partial<SandboxRow> = {};
    if (fields.isolation !== undefined) set.isolation = fields.isolation;
    if (fields.guestUser !== undefined) set.guestUser = fields.guestUser;
    if (fields.state !== undefined) set.state = fields.state;
    if (fields.lastError !== undefined) set.lastError = fields.lastError;
    if (fields.customized !== undefined) set.customized = fields.customized;
    if (fields.keep !== undefined) set.keep = fields.keep;
    if (fields.ref !== undefined) Object.assign(set, { providerId: fields.ref.providerId, providerRef: fields.ref.id, name: fields.ref.name });
    if (Object.keys(set).length) await this.db.update(sandboxes).set(set).where(eq(sandboxes.id, id));
  }
  async delete(id: string) {
    await this.db.delete(sandboxes).where(eq(sandboxes.id, id));
  }
}

export class SqlitePaletteStore implements PaletteStore {
  constructor(private readonly db: Db) {}
  async get(sha256: string) {
    const row = (await this.db.select().from(paletteStore).where(eq(paletteStore.sha256, sha256)))[0];
    const parsed = row ? Palette.safeParse(row.palette) : null;
    return parsed?.success ? parsed.data : null;
  }
  async save(sha256: string, palette: Palette) {
    await this.db.insert(paletteStore).values({ sha256, palette }).onConflictDoNothing();
  }
  async retain(keep: ReadonlySet<string>) {
    const rows = await this.db.select({ sha256: paletteStore.sha256 }).from(paletteStore);
    const drop = rows.map((r) => r.sha256).filter((h) => !keep.has(h));
    if (drop.length) await this.db.delete(paletteStore).where(inArray(paletteStore.sha256, drop));
  }
}

export class SqliteRuns implements CommandRunRepository {
  constructor(private readonly db: Db) {}
  async save(run: CommandRun) {
    await this.db.insert(commandRuns).values(run).onConflictDoUpdate({ target: commandRuns.id, set: run });
  }
  async get(id: string) {
    const row = (await this.db.select().from(commandRuns).where(eq(commandRuns.id, id)))[0];
    return row ? CommandRun.parse(row) : null;
  }
  async listByProject(projectId: string, limit: number) {
    const rows = await this.db
      .select()
      .from(commandRuns)
      .where(eq(commandRuns.projectId, projectId))
      .orderBy(desc(commandRuns.startedAt))
      .limit(limit);
    return rows.map((r) => CommandRun.parse(r));
  }
  async listByStatus(statuses: readonly CommandRun['status'][]) {
    const rows = await this.db.select().from(commandRuns).where(inArray(commandRuns.status, [...statuses]));
    return rows.map((r) => CommandRun.parse(r));
  }
}

export class SqliteApprovals implements ApprovalRepository {
  constructor(private readonly db: Db) {}
  async save(request: ApprovalRequest) {
    await this.db.insert(approvals).values(request).onConflictDoUpdate({ target: approvals.id, set: request });
  }
  async get(id: string) {
    const row = (await this.db.select().from(approvals).where(eq(approvals.id, id)))[0];
    return row ? ApprovalRequest.parse(row) : null;
  }
  async listPending() {
    const rows = await this.db.select().from(approvals).where(eq(approvals.status, 'pending'));
    return rows.map((r) => ApprovalRequest.parse(r));
  }
}

export class SqliteSources implements SourceRepository {
  constructor(private readonly db: Db) {}
  async list() {
    return (await this.db.select().from(marketplaceSources)).map((r) => MarketplaceSource.parse(r));
  }
  async get(id: string) {
    const row = (await this.db.select().from(marketplaceSources).where(eq(marketplaceSources.id, id)))[0];
    return row ? MarketplaceSource.parse(row) : null;
  }
  async save(source: MarketplaceSource) {
    await this.db.insert(marketplaceSources).values(source).onConflictDoUpdate({ target: marketplaceSources.id, set: source });
  }
  async delete(id: string) {
    await this.db.delete(marketplaceSources).where(eq(marketplaceSources.id, id));
  }
}

export class SqliteRequests implements CommandRequestRepository {
  constructor(private readonly db: Db) {}
  async save(request: CommandRequest) {
    await this.db.insert(commandRequests).values(request).onConflictDoUpdate({ target: commandRequests.id, set: request });
  }
  async get(id: string) {
    const row = (await this.db.select().from(commandRequests).where(eq(commandRequests.id, id)))[0];
    return row ? CommandRequest.parse(row) : null;
  }
  async listPending() {
    const rows = await this.db.select().from(commandRequests).where(eq(commandRequests.status, 'pending'));
    return rows.map((r) => CommandRequest.parse(r));
  }
  async listByProject(projectId: string, limit: number) {
    const rows = await this.db
      .select()
      .from(commandRequests)
      .where(eq(commandRequests.projectId, projectId))
      .orderBy(desc(commandRequests.createdAt))
      .limit(limit);
    return rows.map((r) => CommandRequest.parse(r));
  }
  async countSince(worktreeId: string, sinceIso: string) {
    const rows = await this.db
      .select({ id: commandRequests.id })
      .from(commandRequests)
      .where(and(eq(commandRequests.worktreeId, worktreeId), gte(commandRequests.createdAt, sinceIso)));
    return rows.length;
  }
}

export class SqliteAppSettings implements AppSettingsRepository {
  constructor(private readonly db: Db) {}
  async get(key: string) {
    return (await this.db.select().from(appSettings).where(eq(appSettings.key, key)))[0]?.value;
  }
  async set(key: string, value: unknown) {
    await this.db.insert(appSettings).values({ key, value }).onConflictDoUpdate({ target: appSettings.key, set: { value } });
  }
}
