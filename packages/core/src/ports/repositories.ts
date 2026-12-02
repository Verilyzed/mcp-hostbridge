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
  save(worktree: Worktree): Promise<void>;
  delete(id: string): Promise<void>;
}

export interface SandboxRepository {
  getByWorktree(worktreeId: string): Promise<Sandbox | null>;
  save(sandbox: Sandbox): Promise<void>;
  /**
   * Changes only the given fields, so writers of different fields (isolation
   * check, git state) never undo each other. No-op when the sandbox is gone.
   */
  update(id: string, fields: SandboxUpdate): Promise<void>;
  delete(id: string): Promise<void>;
}

export type SandboxUpdate = Partial<Pick<Sandbox, 'isolation' | 'git' | 'guestUser'>>;

export interface StoredPalette {
  palette: Palette;
  /** builtin, file, url or clipboard. */
  source: string;
  importedAt: string;
}

export interface PaletteRepository {
  list(): Promise<StoredPalette[]>;
  get(id: string, version: string): Promise<StoredPalette | null>;
  save(entry: StoredPalette): Promise<void>;
  delete(id: string, version: string): Promise<void>;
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
