import type { ProjectView } from '@hostbridge/core';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { AuditLog } from './AuditTab';
import { CommandsSection } from './Commands';
import { ProjectSettings } from './ProjectSettings';
import { type ProjectTab, projectHref } from './routes';
import { SandboxesTab } from './SandboxesTab';
import { Chip, ErrorText, FlatSections } from './ui';
import { WorktreesSection } from './Worktrees';

export function ProjectPage({
  id,
  tab = 'worktrees',
  sub = null,
  focusWorktree = null,
}: {
  id: string;
  tab?: ProjectTab;
  sub?: string | null;
  focusWorktree?: string | null;
}) {
  const project = useQuery({ queryKey: ['project', id], queryFn: () => api.project(id) });
  if (project.isLoading) return <p className="muted">Loading…</p>;
  if (!project.data) return <ErrorText error={project.error ?? 'Project not found'} />;
  const p = project.data;

  return (
    <div className="stack">
      <section className="project-head">
        <div>
          <a href="#/" className="muted small">
            ← Projects
          </a>
          <h1>{p.name}</h1>
          <code className="muted path">{p.hostPath}</code>
          {p.stack.stacks.length > 0 && (
            <p className="row wrap-row">
              {p.stack.stacks.map((s) => (
                <Chip key={s} tone="muted">
                  {s}
                </Chip>
              ))}
            </p>
          )}
        </div>
      </section>

      <TabBar project={p} tab={tab} />
      {/* Commands do not run while the file differs from what was accepted, so this shows on every tab. */}
      {p.configDrift !== 'none' && <ConfigDriftBanner project={p} onSettings={tab === 'settings' && sub === 'file'} />}
      <FlatSections>
        {tab === 'worktrees' && <WorktreesSection project={p} focusId={focusWorktree} />}
        {tab === 'sandboxes' && <SandboxesTab project={p} sub={sub} />}
        {tab === 'commands' && <CommandsSection project={p} />}
        {tab === 'audit' && <AuditLog project={p} />}
        {tab === 'settings' && <ProjectSettings project={p} sub={sub} />}
      </FlatSections>
    </div>
  );
}

function ConfigDriftBanner({ project: p, onSettings }: { project: ProjectView; onSettings: boolean }) {
  if (onSettings) return null; // the review itself is on this page
  return (
    <section className="panel attention row" role="status">
      <p>
        <strong>.hostbridge/project.json changed on disk.</strong> HostBridge keeps using the version you accepted until you review the change.
      </p>
      <a className="button primary small" href={projectHref(p.id, 'settings', 'file')}>
        Review
      </a>
    </section>
  );
}

/** One tab per topic, with a count or a mark where something needs the user. */
function TabBar({ project: p, tab }: { project: ProjectView; tab: ProjectTab }) {
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: api.approvals, refetchInterval: 15_000 });
  const requests = useQuery({ queryKey: ['requests', p.id], queryFn: () => api.projectRequests(p.id) });
  const ids = new Set(p.worktrees.map((w) => w.id));
  const waitingApprovals = (approvals.data ?? []).filter((a) => ids.has(a.worktreeId)).length;
  const pendingRequests = requests.data?.filter((r) => r.status === 'pending').length ?? 0;
  const sandboxes = p.worktrees.filter((w) => w.sandbox !== null);
  const sandboxProblem = sandboxes.some((w) => w.sandbox?.isolation?.ok === false);
  const items: { tab: ProjectTab; label: string; meta?: string; hot?: boolean; warn?: boolean }[] = [
    { tab: 'worktrees', label: 'Worktrees', meta: String(p.worktrees.length), hot: waitingApprovals > 0 },
    { tab: 'sandboxes', label: 'Sandboxes', meta: String(sandboxes.length), warn: sandboxProblem },
    { tab: 'commands', label: 'Commands', meta: pendingRequests ? `${pendingRequests} request${pendingRequests === 1 ? '' : 's'}` : undefined, hot: pendingRequests > 0 },
    { tab: 'audit', label: 'Audit log' },
    { tab: 'settings', label: 'Settings', warn: p.configDrift !== 'none' },
  ];
  return (
    <nav className="project-tabs" aria-label="This project">
      {items.map((i) => (
        <a
          key={i.tab}
          href={projectHref(p.id, i.tab)}
          className={`project-tab${i.hot ? ' hot' : ''}${i.warn ? ' warn' : ''}`}
          aria-current={i.tab === tab ? 'page' : undefined}
        >
          {i.label}
          {i.meta && <span className="count">{i.meta}</span>}
          {i.warn && (
            <span className="count" title="Needs attention" aria-label="needs attention">
              !
            </span>
          )}
        </a>
      ))}
    </nav>
  );
}
