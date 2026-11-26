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
  delete(id: string): Promise<void>;
}
