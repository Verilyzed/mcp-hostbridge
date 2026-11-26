import type { EventBus } from '../events/bus';
import type { FolderPicker, HostFolderInspector } from '../ports/host-folder';
import type { ProjectRepository, SandboxRepository, WorktreeRepository } from '../ports/repositories';
import type { SandboxProvider } from '../ports/sandbox-provider';
import type { BackgroundTasks, Clock, IdGenerator } from '../ports/system';

export interface CoreSettings {
  /** Provider image for new sandboxes, e.g. `ubuntu`. */
  sandboxImage: string;
  /** Block other sandboxes and host IPs (internet stays reachable). */
  isolateNetwork: boolean;
}

export interface CoreDeps {
  projects: ProjectRepository;
  worktrees: WorktreeRepository;
  sandboxes: SandboxRepository;
  provider: SandboxProvider;
  folders: HostFolderInspector;
  folderPicker?: FolderPicker;
  events: EventBus;
  clock: Clock;
  ids: IdGenerator;
  tasks: BackgroundTasks;
  settings: CoreSettings;
}
