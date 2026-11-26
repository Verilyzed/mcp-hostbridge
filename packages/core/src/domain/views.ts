import type { Project } from './project';
import type { Sandbox } from './sandbox';
import type { Worktree } from './worktree';

/** Read model returned by the API: a project with its worktrees and their sandboxes. */
export interface WorktreeView extends Worktree {
  sandbox: Sandbox | null;
}

export interface ProjectView extends Project {
  worktrees: WorktreeView[];
  /** `.hostbridge/project.json` on disk differs from the accepted config. */
  configDrift: 'none' | 'changed' | 'deleted' | 'unsafe';
}
