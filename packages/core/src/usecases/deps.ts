import type { EventBus } from '../events/bus';
import type { FolderPicker, HostFolderInspector, ProjectConfigStore, ProjectValueReader } from '../ports/host-folder';
import type {
  ApprovalRepository,
  CommandRequestRepository,
  CommandRunRepository,
  AppSettingsRepository,
  PaletteStore,
  ProjectRepository,
  SandboxRepository,
  WorktreeRepository,
} from '../ports/repositories';
import type { SandboxProvider } from '../ports/sandbox-provider';
import type { GitPort } from '../ports/git';
import type { MarketplaceReader, SourceRepository } from '../ports/marketplace';
import type { ProcessRunner, ProcessSupervisor } from '../ports/process-runner';
import type { PullRequestPort } from '../ports/pull-requests';
import type { SecretStore } from '../ports/secret-store';
import type { EditorSettingsInspector, RemoteEditorAccess, SshConfigInspector, TerminalAccess } from '../ports/sandbox-provider';
import type { BackgroundTasks, Clock, ContentHasher, IdGenerator, TempFiles, Timers } from '../ports/system';

export interface CoreSettings {
  /** Provider image for new sandboxes, e.g. `ubuntu`. */
  sandboxImage: string;
  /** Block other sandboxes and host IPs (internet stays reachable). */
  isolateNetwork: boolean;
  /** Hosts whose `origin` counts as GitHub for the pull requests feature, e.g. github.com. */
  githubHosts: string[];
  /** Largest git bundle accepted from an isolated sandbox. */
  bundleMaxBytes: number;
  /** Source of packages/guest/guest.js, installed into every sandbox. null skips the bootstrap. */
  guestAgent: string | null;
  /** How long a command waits for the user's approval. */
  approvalTimeoutMs: number;
  host: {
    os: string;
    /** PATH for host commands (launchd gives the daemon a minimal one). */
    path: string;
    /** Snapshot of the daemon's environment; commands get only allowlisted names. */
    env: Record<string, string | undefined>;
  };
}

export interface CoreDeps {
  projects: ProjectRepository;
  worktrees: WorktreeRepository;
  sandboxes: SandboxRepository;
  provider: SandboxProvider;
  folders: HostFolderInspector;
  configStore: ProjectConfigStore;
  /** Allowed param values read from project files (Melos scripts, npm scripts). */
  projectValues: ProjectValueReader;
  /** Content of installed palettes, by hash. */
  palettes: PaletteStore;
  runs: CommandRunRepository;
  approvals: ApprovalRepository;
  requests: CommandRequestRepository;
  /** Runs approved commands on the host. */
  runner: ProcessRunner;
  /** Starts background commands (flutter run, watchers). */
  supervisor: ProcessSupervisor;
  timers: Timers;
  git: GitPort;
  sources: SourceRepository;
  marketplace: MarketplaceReader;
  /** Small app-wide settings that are not secrets (default Claude model). */
  appSettings: AppSettingsRepository;
  /** Host secret storage (Keychain on macOS) for the shared Claude login. */
  secrets: SecretStore;
  /** GitHub pull requests with the user's login (`gh`); absent: the feature reports itself unavailable. */
  pullRequests?: PullRequestPort;
  /** How VS Code attaches to a sandbox over SSH (provider-specific), if supported. */
  editor?: RemoteEditorAccess;
  /** Reads the Mac's ssh client config, to check that an editor connection forwards nothing into the sandbox. */
  ssh?: SshConfigInspector;
  /** Reads the Mac's VS Code settings, to check that a sandbox window cannot ask for git credentials. */
  editorSettings?: EditorSettingsInspector;
  /** How a person attaches a terminal to a sandbox (provider-specific), if supported. */
  terminal?: TerminalAccess;
  folderPicker?: FolderPicker;
  events: EventBus;
  clock: Clock;
  hash: ContentHasher;
  ids: IdGenerator;
  tasks: BackgroundTasks;
  /** Scratch files for git bundles in transit. */
  tempFiles: TempFiles;
  settings: CoreSettings;
}
