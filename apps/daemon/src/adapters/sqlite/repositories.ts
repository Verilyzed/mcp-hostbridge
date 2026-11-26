import {
  IsolationReport,
  type Project,
  type ProjectRepository,
  ProvisionStep,
  type Sandbox,
  type SandboxRepository,
  type Worktree,
  type WorktreeRepository,
} from '@hostbridge/core';
import { eq, inArray } from 'drizzle-orm';
import type { Db } from './db';
import { projects, sandboxes, worktrees } from './schema';

export class SqliteProjects implements ProjectRepository {
  constructor(private readonly db: Db) {}
  async list(): Promise<Project[]> {
    return this.db.select().from(projects);
  }
  async get(id: string) {
    return (await this.db.select().from(projects).where(eq(projects.id, id)))[0] ?? null;
  }
  async findBySlug(slug: string) {
    return (await this.db.select().from(projects).where(eq(projects.slug, slug)))[0] ?? null;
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
  completedSteps: ProvisionStep.array().catch([]).parse(row.completedSteps),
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
  async save(worktree: Worktree) {
    await this.db.insert(worktrees).values(worktree).onConflictDoUpdate({ target: worktrees.id, set: worktree });
  }
  async delete(id: string) {
    await this.db.delete(worktrees).where(eq(worktrees.id, id));
  }
}

type SandboxRow = typeof sandboxes.$inferSelect;
const toSandbox = (row: SandboxRow): Sandbox => ({
  id: row.id,
  worktreeId: row.worktreeId,
  ref: { providerId: row.providerId, id: row.providerRef, name: row.name },
  guestPath: row.guestPath,
  isolation: row.isolation == null ? null : IsolationReport.nullable().catch(null).parse(row.isolation),
  createdAt: row.createdAt,
});

export class SqliteSandboxes implements SandboxRepository {
  constructor(private readonly db: Db) {}
  async getByWorktree(worktreeId: string) {
    const row = (await this.db.select().from(sandboxes).where(eq(sandboxes.worktreeId, worktreeId)))[0];
    return row ? toSandbox(row) : null;
  }
  async save(sandbox: Sandbox) {
    const row: SandboxRow = {
      id: sandbox.id,
      worktreeId: sandbox.worktreeId,
      providerId: sandbox.ref.providerId,
      providerRef: sandbox.ref.id,
      name: sandbox.ref.name,
      guestPath: sandbox.guestPath,
      isolation: sandbox.isolation,
      createdAt: sandbox.createdAt,
    };
    await this.db.insert(sandboxes).values(row).onConflictDoUpdate({ target: sandboxes.id, set: row });
  }
  async delete(id: string) {
    await this.db.delete(sandboxes).where(eq(sandboxes.id, id));
  }
}
