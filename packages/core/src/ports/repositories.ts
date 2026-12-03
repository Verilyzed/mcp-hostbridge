import type { ApprovalRequest, CommandRun } from '../domain/audit';
import type { CommandRequest } from '../domain/command-request';
import type { Palette } from '../domain/palette';
import type { Project } from '../domain/project';
import type { Sandbox } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';

export interface ProjectRepository {
  list(): Promise<Project[]>;
  get(id: string): Promise<Project | null>;
  findBySlug(slug: string): Promise<Project | null>;
  save(project: Project): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface WorktreeRepository {
  listByProject(projectId: string): Promise<Worktree[]>;
  listByState(states: readonly Worktree['state'][]): Promise<Worktree[]>;
  get(id: string): Promise<Worktree | null>;
  /** Inserts or replaces the worktree, except its `git` state of an existing row: that changes only through `update`, so a state change never undoes a fresh git state. */
  save(worktree: Worktree): Promise<void>;
  /** Changes only the given fields, so the git state never undoes a state change (and the other way round). No-op when the worktree is gone. */
  update(id: string, fields: WorktreeUpdate): Promise<void>;
  /** The worktrees that live in one sandbox. */
  listBySandbox(sandboxId: string): Promise<Worktree[]>;
  delete(id: string): Promise<void>;
}

export type WorktreeUpdate = Partial<Pick<Worktree, 'git'>>;

export interface SandboxRepository {
  get(id: string): Promise<Sandbox | null>;
  listByProject(projectId: string): Promise<Sandbox[]>;
  listByState(states: readonly Sandbox['state'][]): Promise<Sandbox[]>;
  save(sandbox: Sandbox): Promise<void>;
  /**
   * Changes only the given fields, so writers of different fields (isolation
   * check, git state) never undo each other. No-op when the sandbox is gone.
   */
  update(id: string, fields: SandboxUpdate): Promise<void>;
  delete(id: string): Promise<void>;
}

export type SandboxUpdate = Partial<Pick<Sandbox, 'isolation' | 'guestUser' | 'state' | 'lastError' | 'customized' | 'keep' | 'ref'>>;

/**
 * Content of installed palettes, by the SHA-256 of their canonical JSON. Not a
 * library: projects pin `id@version` + hash, and this keeps what they pinned.
 */
export interface PaletteStore {
  get(sha256: string): Promise<Palette | null>;
  save(sha256: string, palette: Palette): Promise<void>;
  /** Drops content no project pins any more. */
  retain(keep: ReadonlySet<string>): Promise<void>;
}

export interface CommandRunRepository {
  save(run: CommandRun): Promise<void>;
  get(id: string): Promise<CommandRun | null>;
  listByProject(projectId: string, limit: number): Promise<CommandRun[]>;
  listByStatus(statuses: readonly CommandRun['status'][]): Promise<CommandRun[]>;
}

export interface ApprovalRepository {
  save(request: ApprovalRequest): Promise<void>;
  get(id: string): Promise<ApprovalRequest | null>;
  listPending(): Promise<ApprovalRequest[]>;
}

export interface CommandRequestRepository {
  save(request: CommandRequest): Promise<void>;
  get(id: string): Promise<CommandRequest | null>;
  listPending(): Promise<CommandRequest[]>;
  listByProject(projectId: string, limit: number): Promise<CommandRequest[]>;
  /** Requests a worktree made since `sinceIso` (rate limit). */
  countSince(worktreeId: string, sinceIso: string): Promise<number>;
}

/** Small app-wide settings that are not secrets (e.g. the default Claude model): one JSON value per key. */
export interface AppSettingsRepository {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
}
