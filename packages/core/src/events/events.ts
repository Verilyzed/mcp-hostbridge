import type { ApprovalRequest, CommandRun } from '../domain/audit';
import type { CommandRequest } from '../domain/command-request';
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
      type: 'SandboxStateChanged';
      at: string;
      projectId: string;
      sandboxId: string;
      change: 'creating' | 'ready' | 'failed' | 'started' | 'stopped' | 'removed' | 'updated';
    }
  | { type: 'WorktreeJoinedSandbox'; at: string; projectId: string; worktreeId: string; sandboxId: string }
  | { type: 'SandboxStopped'; at: string; projectId: string; worktreeId: string; sandboxId: string }
  | { type: 'SandboxGitChanged'; at: string; projectId: string; worktreeId: string }
  | {
      type: 'SandboxIsolationChecked';
      at: string;
      projectId: string;
      /** '' when the check was of a sandbox that has no worktree. */
      worktreeId: string;
      sandboxName: string;
      report: IsolationReport;
    }
  | { type: 'ProjectConfigChanged'; at: string; projectId: string }
  | { type: 'WorktreeRemoved'; at: string; projectId: string; worktreeId: string; branch: string | null }
  | { type: 'MarketplaceChanged'; at: string; sourceId: string }
  | { type: 'ClaudeLoginChanged'; at: string; configured: boolean }
  | { type: 'ClaudeSettingsChanged'; at: string }
  | { type: 'ClaudeCredentialIssued'; at: string; projectId: string; worktreeId: string }
  | { type: 'ApprovalRequested'; at: string; projectId: string; approval: ApprovalRequest }
  | { type: 'ApprovalDecided'; at: string; projectId: string; approval: ApprovalRequest }
  | { type: 'CommandRequested'; at: string; projectId: string; request: CommandRequest }
  | { type: 'CommandRequestDecided'; at: string; projectId: string; request: CommandRequest }
  | { type: 'CommandRunStarted'; at: string; projectId: string; runId: string; commandId: string }
  | {
      type: 'CommandRunFinished';
      at: string;
      projectId: string;
      worktreeId: string;
      runId: string;
      commandId: string;
      status: CommandRun['status'];
      exitCode: number | null;
      durationMs: number | null;
    };

export type DomainEventType = DomainEvent['type'];
