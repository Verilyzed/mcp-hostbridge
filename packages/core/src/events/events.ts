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
    };

export type DomainEventType = DomainEvent['type'];
