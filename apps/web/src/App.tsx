import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from './api';
import { PalettesPage } from './PalettesPage';
import { ProjectPage } from './ProjectPage';
import { ProjectsPage } from './ProjectsPage';
import { RequestRow } from './Requests';
import { SettingsPage } from './SettingsPage';
import { Argv, Chip, ErrorText, time } from './ui';

const EVENTS = [
  'ProjectAdded',
  'ProjectRemoved',
  'WorktreeStateChanged',
  'SandboxCreated',
  'SandboxIsolationChecked',
  'ProjectConfigChanged',
  'PaletteLibraryChanged',
  'ClaudeLoginChanged',
  'ApprovalRequested',
  'ApprovalDecided',
  'CommandRequested',
  'CommandRequestDecided',
  'CommandRunStarted',
  'CommandRunFinished',
];

/** Any domain event refreshes what is on screen. */
function useLiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    const source = new EventSource('/api/events');
    const refresh = () => qc.invalidateQueries();
    for (const type of EVENTS) source.addEventListener(type, refresh);
    return () => source.close();
  }, [qc]);
}

type Route = { page: 'projects' } | { page: 'project'; id: string } | { page: 'palettes' } | { page: 'settings' };
function parseHash(): Route {
  const [, page, id] = location.hash.split('/');
  if (page === 'project' && id) return { page: 'project', id };
  if (page === 'palettes') return { page: 'palettes' };
  if (page === 'settings') return { page: 'settings' };
  return { page: 'projects' };
}
function useRoute(): Route {
  const [route, setRoute] = useState(parseHash);
  useEffect(() => {
    const on = () => setRoute(parseHash());
    window.addEventListener('hashchange', on);
    return () => window.removeEventListener('hashchange', on);
  }, []);
  return route;
}

export function App() {
  useLiveUpdates();
  const route = useRoute();
  const provider = useQuery({ queryKey: ['provider'], queryFn: api.provider, refetchInterval: 30_000 });

  return (
    <>
      <header className="topbar">
        <div className="wrap topbar-inner">
          <a href="#/" className="brand">
            HostBridge
          </a>
          <nav>
            <a href="#/" aria-current={route.page === 'projects' || route.page === 'project' ? 'page' : undefined}>
              Projects
            </a>
            <a href="#/palettes" aria-current={route.page === 'palettes' ? 'page' : undefined}>
              Palettes
            </a>
            <a href="#/settings" aria-current={route.page === 'settings' ? 'page' : undefined}>
              Settings
            </a>
          </nav>
          {provider.data && (
            <Chip tone={provider.data.available ? 'ok' : 'bad'}>
              {provider.data.id} {provider.data.available ? 'running' : 'not running'}
            </Chip>
          )}
        </div>
      </header>
      <main className="wrap">
        <Approvals />
        {route.page === 'projects' && <ProjectsPage provider={provider.data} />}
        {route.page === 'project' && <ProjectPage id={route.id} />}
        {route.page === 'palettes' && <PalettesPage />}
        {route.page === 'settings' && <SettingsPage />}
      </main>
    </>
  );
}

/** Pending approvals are the one thing that blocks the agent, so they sit above every page. */
function Approvals() {
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: api.approvals, refetchInterval: 15_000 });
  const requests = useQuery({ queryKey: ['requests'], queryFn: api.requests, refetchInterval: 15_000 });
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const count = (approvals.data?.length ?? 0) + (requests.data?.length ?? 0);
  if (!count) return null;
  const name = (id: string) => projects.data?.find((p) => p.id === id)?.name ?? id;
  return (
    <section className="approvals" aria-label="Commands waiting for approval">
      <h2>{count === 1 ? 'A command is' : `${count} commands are`} waiting for your approval</h2>
      {requests.data?.map((r) => (
        <RequestRow key={r.id} request={r} projectName={name(r.projectId)} />
      ))}
      {approvals.data?.map((a) => (
        <ApprovalRow key={a.id} approval={a} projectName={name(a.projectId)} />
      ))}
    </section>
  );
}

function ApprovalRow({ approval: a, projectName }: { approval: import('@hostbridge/core').ApprovalRequest; projectName: string }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: (approve: boolean) => api.decide(a.id, approve, reason || undefined),
    onSettled: () => qc.invalidateQueries(),
  });
  return (
    <article className="approval">
      <div className="approval-head">
        <strong>{a.commandId}</strong>
        <span className="muted">
          {projectName} · {a.description}
        </span>
        <span className="muted small">expires {time(a.expiresAt)}</span>
      </div>
      <Argv argv={a.argv} />
      <p className="muted small">
        in <code>{a.cwd}</code>
      </p>
      <div className="row wrap-row">
        <button type="button" className="primary" disabled={decide.isPending} onClick={() => decide.mutate(true)}>
          Run it
        </button>
        <input
          id={`reason-${a.id}`}
          aria-label="Reason for denying (optional, sent to the agent)"
          placeholder="Reason for denying (optional, sent to the agent)"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
        />
        <button type="button" className="danger" disabled={decide.isPending} onClick={() => decide.mutate(false)}>
          Deny
        </button>
      </div>
      <ErrorText error={decide.error} />
    </article>
  );
}
