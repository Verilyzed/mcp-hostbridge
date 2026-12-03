import type { ProjectView, WorktreeView } from '@hostbridge/core';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { ModeBadge } from './modes';
import { projectHref } from './routes';
import { Chip } from './ui';
import { deepLink, label } from './worktree-list';

/**
 * The project's sandboxes. Until a sandbox can hold several worktrees (phase 9)
 * each worktree has exactly one of its own, so this is a read-only overview.
 */
export function SandboxesTab({ project: p }: { project: ProjectView }) {
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.channels, refetchInterval: 5_000 });
  const rows = p.worktrees.filter((w): w is WorktreeView & { sandbox: NonNullable<WorktreeView['sandbox']> } => w.sandbox !== null);
  const running = (w: WorktreeView) => channels.data?.some((c) => c.worktreeId === w.id && c.state === 'connected') ?? false;
  return (
    <section className="panel" aria-label="Sandboxes">
      <div className="section-head">
        <h2>
          Sandboxes <span className="muted small">{rows.length}</span>
        </h2>
      </div>
      <p className="muted small">
        A sandbox is the machine an agent works in. Today every worktree has one of its own, created with it and deleted with it. Stop and start them from the
        worktree.
      </p>
      {rows.length === 0 && <p className="muted">No sandboxes yet. <a href={projectHref(p.id)}>Create a worktree</a> to get one.</p>}
      {rows.length > 0 && (
        <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Sandbox</th>
              <th>Mode</th>
              <th>State</th>
              <th>Isolation</th>
              <th>Worktree</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((w) => (
              <tr key={w.sandbox.id}>
                <td>
                  <code>{w.sandbox.ref.name}</code>
                </td>
                <td>
                  <ModeBadge mode={w.mode} />
                </td>
                <td>
                  <Chip tone={running(w) ? 'ok' : 'muted'}>{running(w) ? 'running' : 'stopped'}</Chip>
                </td>
                <td>
                  {w.sandbox.isolation === null ? (
                    <Chip tone="muted">not checked</Chip>
                  ) : (
                    <Chip tone={w.sandbox.isolation.ok ? 'ok' : 'bad'}>{w.sandbox.isolation.ok ? 'proven' : 'violated'}</Chip>
                  )}
                </td>
                <td>
                  <a href={deepLink(p.id, w.id)}>{label(w)}</a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
      )}
    </section>
  );
}
