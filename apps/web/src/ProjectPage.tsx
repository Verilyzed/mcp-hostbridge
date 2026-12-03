import type { CommandRun, GitAuth, GitAuthCheck, ProjectView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';
import { CommandsSection } from './Commands';
import { useStored } from './storage';
import { HostFeaturesPanel } from './HostFeatures';
import { Argv, Chip, ConfirmButton, ErrorText, FoldSection, openSection, time } from './ui';
import { WorktreesSection } from './Worktrees';
import { EMPTY_RUN_FILTER, filterRuns, type RunFilter, type RunOutcome } from './worktree-list';

export function ProjectPage({ id, focusWorktree = null }: { id: string; focusWorktree?: string | null }) {
  const project = useQuery({ queryKey: ['project', id], queryFn: () => api.project(id) });
  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.removeProject(id),
    onSuccess: () => {
      qc.invalidateQueries();
      location.hash = '#/';
    },
  });
  if (project.isLoading) return <p className="muted">Loading…</p>;
  if (!project.data) return <ErrorText error={project.error ?? 'Project not found'} />;
  const p = project.data;
  const busy = p.worktrees.some((w) => w.state === 'creating' || w.state === 'deleting');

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
        <ConfirmButton
          label="Remove"
          confirm="Delete the sandbox? The folder stays."
          disabled={busy || remove.isPending}
          onConfirm={() => remove.mutate()}
        />
      </section>
      <ErrorText error={remove.error} />

      <SectionBar project={p} />
      {p.configDrift !== 'none' && <ConfigReview project={p} />}
      <WorktreesSection project={p} focusId={focusWorktree} />
      <HostFeaturesPanel project={p} />
      <CommandsSection project={p} />
      <GitAuthPanel project={p} />
      <ClaudeLoginPanel project={p} />
      <AuditLog project={p} />
    </div>
  );
}

/** Sticky links to each part of the page, with counts. */
function SectionBar({ project: p }: { project: ProjectView }) {
  const commands = useQuery({ queryKey: ['commands', p.id], queryFn: () => api.commands(p.id) });
  const requests = useQuery({ queryKey: ['requests', p.id], queryFn: () => api.projectRequests(p.id) });
  const runs = useQuery({ queryKey: ['runs', p.id], queryFn: () => api.runs(p.id) });
  const pendingRequests = requests.data?.filter((r) => r.status === 'pending').length ?? 0;
  const items: { id: string; label: string; meta?: string; hot?: boolean }[] = [
    { id: 'worktrees', label: 'Worktrees', meta: String(p.worktrees.length) },
    { id: 'features', label: 'Host features' },
    {
      id: 'commands',
      label: 'Commands',
      meta: pendingRequests ? `${pendingRequests} request${pendingRequests === 1 ? '' : 's'}` : commands.data ? String(commands.data.commands.length) : undefined,
      hot: pendingRequests > 0,
    },
    { id: 'login', label: 'Claude login' },
    { id: 'audit', label: 'Audit log', meta: runs.data ? String(runs.data.length) : undefined },
  ];
  return (
    <nav className="section-bar" aria-label="Sections of this project">
      {items.map((i) => (
        <button
          key={i.id}
          type="button"
          className={`ghost small${i.hot ? ' hot' : ''}`}
          onClick={() =>
            i.id === 'worktrees'
              ? document.getElementById('section-worktrees')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              : openSection(i.id)
          }
        >
          {i.label}
          {i.meta && <span className="count">{i.meta}</span>}
        </button>
      ))}
    </nav>
  );
}

function ConfigReview({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const review = useQuery({ queryKey: ['config', p.id], queryFn: () => api.config(p.id) });
  const done = () => qc.invalidateQueries();
  const accept = useMutation({ mutationFn: (hash: string | null) => api.acceptConfig(p.id, hash), onSettled: done });
  const revert = useMutation({ mutationFn: () => api.revertConfig(p.id), onSettled: done });
  const r = review.data;
  return (
    <section className="panel attention">
      <h2>.hostbridge/project.json changed on disk</h2>
      <p>
        HostBridge keeps using the version you accepted. The change may come from git (a teammate) or from the agent,
        which can write to this folder. Review it before accepting.
      </p>
      {r?.unsafeReason && <p className="error">{r.unsafeReason}. Fix the folder by hand; HostBridge will not follow links.</p>}
      {r && !r.unsafeReason && (
        <>
          {r.drift === 'deleted' && <p>The file was deleted. Accepting removes all palettes and overrides.</p>}
          {r.issues.length > 0 && (
            <ul className="error">
              {r.issues.map((i) => (
                <li key={i.path + i.message}>
                  {i.path || 'file'}: {i.message}
                </li>
              ))}
            </ul>
          )}
          {(r.paletteChanges.added.length > 0 || r.paletteChanges.removed.length > 0) && (
            <ul>
              {r.paletteChanges.added.map((x) => (
                <li key={`a${x.id}${x.version}`}>
                  Adds palette <code>{x.id}@{x.version}</code> <span className="muted small">from {x.source}</span>
                  {r.paletteChanges.unavailable
                    .filter((u) => u.ref.id === x.id && u.ref.version === x.version)
                    .map((u) => (
                      <span key={u.reason} className="error">
                        {' '}
                        ({u.reason})
                      </span>
                    ))}
                </li>
              ))}
              {r.paletteChanges.removed.map((x) => (
                <li key={`r${x.id}${x.version}`}>
                  Removes palette <code>{x.id}@{x.version}</code>
                </li>
              ))}
            </ul>
          )}
          <div className="diff">
            <div>
              <h3>Accepted</h3>
              <pre>{JSON.stringify(r.accepted, null, 2)}</pre>
            </div>
            <div>
              <h3>On disk</h3>
              <pre>{r.proposedText ?? '(deleted)'}</pre>
            </div>
          </div>
          <div className="row">
            <button
              type="button"
              className="primary"
              disabled={r.issues.length > 0 || accept.isPending}
              onClick={() => accept.mutate(r.proposedHash)}
            >
              Accept the file on disk
            </button>
            <button type="button" className="secondary" disabled={revert.isPending} onClick={() => revert.mutate()}>
              Restore the accepted version
            </button>
          </div>
        </>
      )}
      <ErrorText error={review.error ?? accept.error ?? revert.error} />
    </section>
  );
}

const decisionTone: Record<CommandRun['decision'], string> = {
  auto: 'ok',
  approved: 'ok',
  denied: 'bad',
  expired: 'bad',
  'policy-deny': 'bad',
  pending: 'warn',
  user: 'ok',
};

const gitAuthLabel = (a: GitAuth) => (a.kind === 'ssh' ? `ssh key ${a.keyPath}` : a.kind === 'gh' ? `gh account ${a.account}` : 'default');

/** Which login the host uses for this project's git remote and pull requests. */
function GitAuthPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const saved = p.gitAuth;
  const [kind, setKind] = useState<GitAuth['kind']>(saved.kind);
  const [keyPath, setKeyPath] = useState(saved.kind === 'ssh' ? saved.keyPath : '~/.ssh/');
  const [account, setAccount] = useState(saved.kind === 'gh' ? saved.account : '');
  const [check, setCheck] = useState<GitAuthCheck | null>(null);
  const draft: GitAuth = kind === 'ssh' ? { kind, keyPath } : kind === 'gh' ? { kind, account } : { kind: 'default' };
  const save = useMutation({
    mutationFn: () => api.setGitAuth(p.id, draft),
    onSuccess: () => setCheck(null),
    onSettled: () => qc.invalidateQueries(),
  });
  const test = useMutation({ mutationFn: () => api.testGitAuth(p.id), onSuccess: setCheck });
  const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
  return (
    <FoldSection id="git-auth" title="Git login" meta={gitAuthLabel(saved)}>
      <p className="muted small">
        What this Mac uses to fetch, push and open pull requests for this project. The sandbox never sees it, and a repository cannot set it for itself.
      </p>
      <div className="row">
        <label>
          <input type="radio" name={`git-auth-${p.id}`} checked={kind === 'default'} onChange={() => setKind('default')} /> Default (your git, ssh and gh setup)
        </label>
        <label>
          <input type="radio" name={`git-auth-${p.id}`} checked={kind === 'ssh'} onChange={() => setKind('ssh')} /> SSH key
        </label>
        <label>
          <input type="radio" name={`git-auth-${p.id}`} checked={kind === 'gh'} onChange={() => setKind('gh')} /> GitHub CLI account
        </label>
      </div>
      {kind === 'ssh' && (
        <p>
          <input
            aria-label="SSH private key path"
            value={keyPath}
            onChange={(e) => setKeyPath(e.target.value)}
            placeholder="~/.ssh/id_ed25519_work"
            size={44}
          />
          <span className="muted small"> Only this key is offered for ssh remotes. A key loaded in ssh-agent works; there is no passphrase prompt.</span>
        </p>
      )}
      {kind === 'gh' && (
        <p>
          <input aria-label="GitHub account" value={account} onChange={(e) => setAccount(e.target.value)} placeholder="github user name" size={24} />
          <span className="muted small"> Used for https remotes and pull requests; log in first with gh auth login. ssh remotes keep using ssh.</span>
        </p>
      )}
      <p>
        <button disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
          Save
        </button>{' '}
        <button disabled={dirty || test.isPending} onClick={() => test.mutate()}>
          Test connection
        </button>
        {check && <span className={check.ok ? 'ok' : 'bad'}> {check.detail}</span>}
      </p>
      <ErrorText error={save.error ?? test.error} />
    </FoldSection>
  );
}

function ClaudeLoginPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const login = useQuery({ queryKey: ['claude-login'], queryFn: api.claudeLogin });
  const set = useMutation({ mutationFn: (shared: boolean) => api.setSharedLogin(p.id, shared), onSettled: () => qc.invalidateQueries() });
  return (
    <FoldSection id="login" title="Claude login" meta={p.sharedClaudeLogin ? 'shared login' : 'own login per sandbox'}>
      <label className="toggle" htmlFor="shared-login">
        <input
          id="shared-login"
          type="checkbox"
          checked={p.sharedClaudeLogin}
          disabled={set.isPending}
          onChange={(e) => set.mutate(e.target.checked)}
        />
        Sandboxes of this project start Claude with the shared login
      </label>
      <p className="muted small">
        {!login.data?.configured
          ? 'No shared login is saved yet; set one under Settings.'
          : p.sharedClaudeLogin
            ? 'Turn this off to log in separately inside each sandbox of this project (takes effect on the next Claude start).'
            : 'Each sandbox asks for its own login when Claude starts.'}{' '}
        <a href="#/settings">Settings</a>
      </p>
      <ErrorText error={set.error} />
    </FoldSection>
  );
}

const outcomeLabel: Record<RunOutcome, string> = { ok: 'Succeeded', failed: 'Failed', denied: 'Denied', open: 'Running / waiting' };

function AuditLog({ project: p }: { project: ProjectView }) {
  const runs = useQuery({ queryKey: ['runs', p.id], queryFn: () => api.runs(p.id) });
  const [filter, setFilter] = useStored<RunFilter>(`audit-filter:${p.id}`, EMPTY_RUN_FILTER);
  const all = runs.data ?? [];
  const shown = filterRuns(all, filter);
  const commandIds = [...new Set(all.map((r) => r.commandId))].sort();
  // Runs keep their branch after the worktree is deleted; offer both live and archived ones.
  const worktrees = new Map<string, string>();
  for (const r of all) worktrees.set(r.worktreeId, r.branch ?? 'Main folder');
  for (const w of p.worktrees) worktrees.set(w.id, w.branch ?? 'Main folder');
  const filtering = filter.worktreeId || filter.commandId || filter.outcome || filter.text.trim();
  return (
    <FoldSection id="audit" title="Audit log" meta={runs.data ? `last ${all.length}` : undefined}>
      {all.length === 0 && <p className="muted">No commands have run yet.</p>}
      {all.length > 0 && (
        <div className="list-tools">
          <input
            id={`audit-search-${p.id}`}
            type="search"
            className="search"
            aria-label="Search the audit log by command, arguments or branch"
            placeholder="Search command, arguments, branch"
            value={filter.text}
            onChange={(e) => setFilter((f) => ({ ...f, text: e.target.value }))}
          />
          <select id={`audit-worktree-${p.id}`} aria-label="Worktree" value={filter.worktreeId} onChange={(e) => setFilter((f) => ({ ...f, worktreeId: e.target.value }))}>
            <option value="">All worktrees</option>
            {[...worktrees].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
          <select id={`audit-command-${p.id}`} aria-label="Command" value={filter.commandId} onChange={(e) => setFilter((f) => ({ ...f, commandId: e.target.value }))}>
            <option value="">All commands</option>
            {commandIds.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select
            id={`audit-outcome-${p.id}`}
            aria-label="Outcome"
            value={filter.outcome}
            onChange={(e) => setFilter((f) => ({ ...f, outcome: e.target.value as RunFilter['outcome'] }))}
          >
            <option value="">Any outcome</option>
            {(Object.keys(outcomeLabel) as RunOutcome[]).map((o) => (
              <option key={o} value={o}>
                {outcomeLabel[o]}
              </option>
            ))}
          </select>
        </div>
      )}
      {filtering && (
        <p className="muted small">
          {shown.length} of {all.length} shown ·{' '}
          <button type="button" className="link" onClick={() => setFilter(EMPTY_RUN_FILTER)}>
            Clear filters
          </button>
        </p>
      )}
      {shown.length > 0 && (
        <div className="table-wrap">
          <table className="audit">
            <thead>
              <tr>
                <th>When</th>
                <th>Command</th>
                <th>Decision</th>
                <th className="num">Exit</th>
                <th className="num">Time</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((r) => (
                <tr key={r.id}>
                  <td className="nowrap small">
                    {time(r.startedAt)}
                    {r.branch && <div className="muted small">{r.branch}</div>}
                  </td>
                  <td>
                    <details>
                      <summary>
                        <strong>{r.commandId}</strong> {r.argv.length > 0 && <Argv argv={r.argv} />}
                      </summary>
                      {r.error && <p className="error">{r.error}</p>}
                      {r.stdout && <pre>{r.stdout}</pre>}
                      {r.stderr && <pre className="stderr">{r.stderr}</pre>}
                    </details>
                  </td>
                  <td>
                    <Chip tone={decisionTone[r.decision]}>{r.decision === 'user' ? 'by you' : r.decision}</Chip>
                  </td>
                  <td className="num">{r.exitCode ?? '–'}</td>
                  <td className="num">{r.durationMs === null ? '–' : `${(r.durationMs / 1000).toFixed(1)} s`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <ErrorText error={runs.error} />
    </FoldSection>
  );
}
