import type { EventBus, ProcessRunner } from '@hostbridge/core';

/** macOS notification when a command waits for approval. Text is passed as argv, never as script. */
export function notifyApprovals(events: EventBus, runner: ProcessRunner, uiUrl: string) {
  return events.subscribe((e) => {
    if (e.type !== 'ApprovalRequested') return;
    const body = `${e.approval.commandId}: ${e.approval.argv.join(' ')}`.slice(0, 200);
    void runner
      .run(
        [
          '/usr/bin/osascript',
          '-e',
          'on run argv',
          '-e',
          'display notification (item 1 of argv) with title "HostBridge: approval needed" subtitle (item 2 of argv)',
          '-e',
          'end run',
          body,
          `Open ${uiUrl}`,
        ],
        { timeoutMs: 10_000 },
      )
      .catch(() => {});
  });
}
