import type { WorkspaceMode } from '@hostbridge/core';

/** How each mode is named and explained everywhere in the UI. */
export const MODES: Record<WorkspaceMode, { label: string; title: string; hint: string }> = {
  mounted: {
    label: 'Mounted',
    title: 'Mounted: a folder on this Mac is shared with the sandbox at /workspace. Host commands are available.',
    hint: 'A git worktree folder on this Mac, shared with the sandbox. Host commands available.',
  },
  isolated: {
    label: 'Isolated',
    title: 'Isolated: the sandbox keeps its own clone; nothing on this Mac is shared. Fetch and push go through HostBridge.',
    hint: 'The sandbox keeps its own clone; nothing on this Mac is shared. No host commands; fetch and push go through HostBridge.',
  },
};

/** Folder (mounted: shared with this Mac) or padlock (isolated: nothing shared). */
export function ModeIcon({ mode }: { mode: WorkspaceMode }) {
  return (
    <svg className="mode-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      {mode === 'mounted' ? (
        <path d="M1.75 3.5h4l1.5 1.5h7v7.5H1.75z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      ) : (
        <>
          <rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </>
      )}
    </svg>
  );
}

export function ModeBadge({ mode }: { mode: WorkspaceMode }) {
  return (
    <span className={`mode-badge mode-${mode}`} title={MODES[mode].title}>
      <ModeIcon mode={mode} />
      {MODES[mode].label}
    </span>
  );
}
