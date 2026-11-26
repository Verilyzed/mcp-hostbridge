import type { ApprovalRequest, CommandRun } from '../domain/audit';
import type { IsolationReport } from '../domain/sandbox';
import type { WorktreeState } from '../domain/worktree';

export type DomainEvent =
  | { type: 'ProjectAdded'; at: string; projectId: string }
  | { type: 'ProjectRemoved'; at: string; projectId: string }
  | {
      type: 'WorktreeStateChanged';
      at: string;
      projectId: string;
      worktreeId: string;
      from: WorktreeState | null;
      to: WorktreeState;
      error: string | null;
    }
  | { type: 'SandboxCreated'; at: string; projectId: string; worktreeId: string; sandboxName: string }
  | {
      type: 'SandboxIsolationChecked';
      at: string;
      projectId: string;
      worktreeId: string;
      sandboxName: string;
      report: IsolationReport;
    }
  | { type: 'ProjectConfigChanged'; at: string; projectId: string }
  | { type: 'PaletteLibraryChanged'; at: string; paletteId: string }
  | { type: 'ApprovalRequested'; at: string; projectId: string; approval: ApprovalRequest }
  | { type: 'ApprovalDecided'; at: string; projectId: string; approval: ApprovalRequest }
  | { type: 'CommandRunStarted'; at: string; projectId: string; runId: string; commandId: string }
  | {
      type: 'CommandRunFinished';
      at: string;
      projectId: string;
      runId: string;
      commandId: string;
      status: CommandRun['status'];
      exitCode: number | null;
    };

export type DomainEventType = DomainEvent['type'];
