import { type DomainEvent, FEATURE_TOOL_NAMES, type ProjectView } from '@hostbridge/core';
import { type QueryClient, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { LONG_RUN_MS, notify } from './notify';
import { PalettesPage } from './PalettesPage';
import { ProjectPage } from './ProjectPage';
import { ProjectsPage } from './ProjectsPage';
import { RequestRow } from './Requests';
import { SettingsPage } from './SettingsPage';
import { Argv, Chip, ErrorText, Highlight, time } from './ui';
import { vscodeLink } from './Worktrees';
import { deepLink, type JumpTarget, jumpTargets, searchTargets } from './worktree-list';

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

/** Any domain event refreshes what is on screen; some also notify (when the viewer opted in). */
function useLiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    const source = new EventSource('/api/events');
    const on = (e: MessageEvent<string>) => {
      void qc.invalidateQueries();
      try {
        notifyFor(JSON.parse(e.data) as DomainEvent, qc);
      } catch {
        /* not JSON: refresh only */
      }
    };
    for (const type of EVENTS) source.addEventListener(type, on as EventListener);
    return () => source.close();
  }, [qc]);
}

function notifyFor(e: DomainEvent, qc: QueryClient) {
  const project = (id: string) => qc.getQueryData<ProjectView[]>(['projects'])?.find((p) => p.id === id)?.name ?? 'HostBridge';
  if (e.type === 'ApprovalRequested') {
    const a = e.approval;
    const what = isFeatureTool(a.commandId) ? (a.description.split('\n')[0] ?? a.commandId) : a.argv.join(' ');
    notify(`Approval needed: ${a.commandId}`, `${project(e.projectId)} · ${what}`, deepLink(e.projectId, a.worktreeId), a.id);
  } else if (e.type === 'CommandRequested') {
    const r = e.request;
    notify(`Claude asks for a new command: ${r.proposed.id}`, `${project(e.projectId)} · ${r.reason}`, deepLink(e.projectId, r.worktreeId), r.id);
  } else if (e.type === 'CommandRunFinished' && (e.durationMs ?? 0) >= LONG_RUN_MS) {
    const ok = e.status === 'finished' && e.exitCode === 0;
    const secs = Math.round((e.durationMs ?? 0) / 1000);
    notify(
      `${e.commandId} ${ok ? 'finished' : 'failed'}`,
      `${project(e.projectId)} · after ${secs} s${e.exitCode !== null && !ok ? ` · exit ${e.exitCode}` : ''}`,
      deepLink(e.projectId, e.worktreeId),
      e.runId,
    );
  }
}

type Route =
  | { page: 'projects' }
  | { page: 'project'; id: string; worktree: string | null }
  | { page: 'palettes' }
  | { page: 'settings' };
function parseHash(): Route {
  const [path = '', query = ''] = location.hash.replace(/^#/, '').split('?');
  const [, page, id] = path.split('/');
  if (page === 'project' && id) return { page: 'project', id, worktree: new URLSearchParams(query).get('worktree') };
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
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: api.approvals, refetchInterval: 15_000 });
  const requests = useQuery({ queryKey: ['requests'], queryFn: api.requests, refetchInterval: 15_000 });
  const waiting = (approvals.data?.length ?? 0) + (requests.data?.length ?? 0);
  const [jumping, setJumping] = useState(false);

  useEffect(() => {
    document.title = waiting ? `(${waiting}) HostBridge` : 'HostBridge';
  }, [waiting]);
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setJumping((j) => !j);
      }
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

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
          <button type="button" className="ghost small jump-button" aria-keyshortcuts="Meta+K Control+K" onClick={() => setJumping(true)}>
            Jump to… <kbd>⌘K</kbd>
          </button>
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
        {route.page === 'project' && <ProjectPage key={route.id} id={route.id} focusWorktree={route.worktree} />}
        {route.page === 'palettes' && <PalettesPage />}
        {route.page === 'settings' && <SettingsPage />}
      </main>
      {jumping && <JumpTo onClose={() => setJumping(false)} />}
    </>
  );
}

/** ⌘K: a quick switcher over projects and branch worktrees. */
function JumpTo({ onClose }: { onClose: () => void }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const results = searchTargets(jumpTargets(projects.data ?? []), query);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => setActive(0), [query]);
  const go = (t: JumpTarget | undefined, inEditor: boolean) => {
    if (!t) return;
    // Isolated worktrees have no host folder to open in the editor: show their page.
    if (inEditor && t.hostPath) location.href = vscodeLink(t.hostPath);
    else location.hash = deepLink(t.projectId, t.worktreeId);
    onClose();
  };
  return (
    <div
      className="overlay"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="jump" role="dialog" aria-modal="true" aria-label="Jump to a project or worktree">
        <input
          ref={input}
          id="jump-input"
          type="search"
          role="combobox"
          aria-expanded="true"
          aria-controls="jump-list"
          aria-activedescendant={results[active] ? `jump-${active}` : undefined}
          placeholder="Jump to project or worktree…"
          value={query}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, results.length - 1));
            } else if (e.key === 'ArrowUp') {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              go(results[active], e.metaKey || e.ctrlKey);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onClose();
            }
          }}
        />
        <ul id="jump-list" role="listbox" aria-label="Matches">
          {results.map((t, n) => (
            <li key={`${t.projectId}:${t.worktreeId ?? ''}`} id={`jump-${n}`} role="option" aria-selected={n === active}>
              <button type="button" className="jump-item" onMouseEnter={() => setActive(n)} onClick={(e) => go(t, e.metaKey || e.ctrlKey)}>
                {t.worktreeId ? <code><Highlight text={t.label} query={query} /></code> : <strong><Highlight text={t.label} query={query} /></strong>}
                <span className="muted small">{t.worktreeId ? `${t.projectName}${t.hostPath === null ? ' · isolated' : ''}` : 'project'}</span>
              </button>
            </li>
          ))}
          {results.length === 0 && <li className="muted small jump-empty">{projects.isLoading ? 'Loading…' : 'Nothing matches.'}</li>}
        </ul>
        <p className="muted small jump-help">
          <kbd>↑</kbd> <kbd>↓</kbd> choose · <kbd>Enter</kbd> open · <kbd>⌘Enter</kbd> open in VS Code · <kbd>Esc</kbd> close
        </p>
      </div>
    </div>
  );
}

/** Pending approvals are the one thing that blocks the agent, so they sit above every page. */
const isFeatureTool = (id: string) => (FEATURE_TOOL_NAMES as readonly string[]).includes(id);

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
  // Host feature tools (git_push, pr_create, …) are HostBridge's own code: show what they will do, not a folder.
  const feature = isFeatureTool(a.commandId);
  const [summary, ...details] = a.description.split('\n\n');
  return (
    <article className="approval">
      <div className="approval-head">
        <strong>{a.commandId}</strong>
        <span className="muted">
          {projectName} · {feature ? summary : a.description}
        </span>
        <span className="muted small">expires {time(a.expiresAt)}</span>
      </div>
      {feature && details.length > 0 && <p className="approval-details">{details.join('\n\n')}</p>}
      <Argv argv={a.argv} />
      {!feature && (
        <p className="muted small">
          in <code>{a.cwd}</code>
        </p>
      )}
      <div className="row wrap-row">
        <button type="button" className="primary" disabled={decide.isPending} onClick={() => decide.mutate(true)}>
          {feature ? 'Allow' : 'Run it'}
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
