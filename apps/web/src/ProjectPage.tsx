import { type CommandInfo, type CommandRun, diffPalettes, type ProjectView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type StoredPalette } from './api';
import { RequestStatus } from './Requests';
import { useStored } from './storage';
import { HostFeaturesPanel } from './HostFeatures';
import { Argv, Chip, ConfirmButton, ErrorText, FoldSection, openSection, PolicyChip, time } from './ui';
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
      <CommandsPanel project={p} />
      <PalettesPanel project={p} />
      <ClaudeLoginPanel project={p} />
      <RequestHistory projectId={p.id} />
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
    { id: 'commands', label: 'Commands', meta: commands.data ? String(commands.data.commands.length) : undefined },
    { id: 'palettes', label: 'Palettes', meta: String(p.config.palettes.length) },
    { id: 'login', label: 'Claude login' },
    ...((requests.data?.length ?? 0) > 0
      ? [{ id: 'requests', label: 'Requests', meta: pendingRequests ? `${pendingRequests} pending` : String(requests.data?.length), hot: pendingRequests > 0 }]
      : []),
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
                  Adds palette <code>{x.id}@{x.version}</code>
                  {r.paletteChanges.missingFromLibrary.some((m) => m.id === x.id && m.version === x.version) && (
                    <span className="error"> (not in your library: import it first)</span>
                  )}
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

function CommandsPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const commands = useQuery({ queryKey: ['commands', p.id], queryFn: () => api.commands(p.id) });
  const done = () => qc.invalidateQueries();
  const setMcp = useMutation({ mutationFn: (v: boolean) => api.setMcp(p.id, v), onSettled: done });
  const locked = p.configDrift !== 'none';

  return (
    <FoldSection
      id="commands"
      title="Host commands (mounted worktrees)"
      meta={commands.data ? `${commands.data.commands.length}` : undefined}
      attention={(commands.data?.problems.length ?? 0) > 0}
      actions={
        (commands.data?.commands.length ?? 0) > 0 && (
          <a className="button secondary small" href={`/api/projects/${p.id}/export`} download>
            Export as palette
          </a>
        )
      }
    >
      {commands.data?.problems.map((m) => (
        <p key={m} className="error">
          {m}
        </p>
      ))}
      {commands.data?.commands.length === 0 && <p className="muted">No commands yet. Install a palette below, or let Claude ask for one (request_command).</p>}
      {(commands.data?.commands.length ?? 0) > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Command</th>
                <th>Runs</th>
                <th>Approval</th>
                <th>Enabled</th>
              </tr>
            </thead>
            <tbody>
              {commands.data?.commands.map((c) => (
                <CommandRow key={c.id} projectId={p.id} command={c} override={p.config.overrides[c.id]} locked={locked} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      <label className="toggle" htmlFor="mcp-command-tools">
        <input
          id="mcp-command-tools"
          type="checkbox"
          checked={p.config.mcp.commandTools}
          disabled={locked || setMcp.isPending}
          onChange={(e) => setMcp.mutate(e.target.checked)}
        />
        Also show each command to the agent as its own tool (besides <code>run_command</code>)
      </label>
      <ErrorText error={setMcp.error} />
    </FoldSection>
  );
}

function CommandRow({
  projectId,
  command: c,
  override,
  locked,
}: {
  projectId: string;
  command: CommandInfo;
  override: import('@hostbridge/core').CommandOverride | undefined;
  locked: boolean;
}) {
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: (next: import('@hostbridge/core').CommandOverride | null) => api.setOverride(projectId, c.id, next),
    onSettled: () => qc.invalidateQueries(),
  });
  const remove = useMutation({
    mutationFn: () => api.removeProjectCommand(projectId, c.id),
    onSettled: () => qc.invalidateQueries(),
  });
  const own = c.paletteId === 'project';
  const update = (patch: Partial<import('@hostbridge/core').CommandOverride>) => {
    const next = { ...(override ?? {}), ...patch };
    for (const k of Object.keys(next) as (keyof typeof next)[]) if (next[k] === undefined) delete next[k];
    save.mutate(Object.keys(next).length ? next : null);
  };
  return (
    <tr>
      <td>
        <strong>{c.id}</strong>{' '}
        <span className="muted small">{own ? 'project command (from a request)' : c.paletteId}</span>
        <div className="muted small">{c.description}</div>
        <Argv argv={c.exec} />
        {own && (
          <ConfirmButton
            label="Remove"
            confirm={`Remove ${c.id} from the project?`}
            disabled={locked || remove.isPending}
            onConfirm={() => remove.mutate()}
          />
        )}
        <ErrorText error={save.error ?? remove.error} />
      </td>
      <td>
        <PolicyChip decision={c.policy.decision} reason={c.policy.reason} />
      </td>
      <td>
        <select
          id={`approval-${c.id}`}
          aria-label={`Approval for ${c.id}`}
          value={override?.approval ?? ''}
          disabled={locked || save.isPending}
          onChange={(e) => update({ approval: (e.target.value || undefined) as never })}
        >
          <option value="">{own ? 'As approved' : 'Palette default'}</option>
          <option value="auto">Run without asking</option>
          <option value="ask">Ask every time</option>
          <option value="deny">Never run</option>
        </select>
      </td>
      <td>
        <input
          id={`enabled-${c.id}`}
          type="checkbox"
          aria-label={`Enable ${c.id}`}
          checked={!override?.disabled}
          disabled={locked || save.isPending}
          onChange={(e) => update({ disabled: e.target.checked ? undefined : true })}
        />
      </td>
    </tr>
  );
}

function PalettesPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const library = useQuery({ queryKey: ['palettes'], queryFn: api.palettes });
  const updates = useQuery({ queryKey: ['updates', p.id], queryFn: () => api.updates(p.id) });
  const [choice, setChoice] = useState('');
  const done = () => qc.invalidateQueries();
  const install = useMutation({
    mutationFn: (ref: { id: string; version: string }) => api.install(p.id, ref),
    onSuccess: () => setChoice(''),
    onSettled: done,
  });
  const uninstall = useMutation({ mutationFn: (paletteId: string) => api.uninstall(p.id, paletteId), onSettled: done });
  const locked = p.configDrift !== 'none';
  const find = (id: string, version: string) => library.data?.find((s) => s.palette.id === id && s.palette.version === version);
  const chosen = choice ? library.data?.find((s) => `${s.palette.id}@${s.palette.version}` === choice) : undefined;
  const installedVersion = chosen ? p.config.palettes.find((r) => r.id === chosen.palette.id) : undefined;

  const updateCount = updates.data?.length ?? 0;
  return (
    <FoldSection
      id="palettes"
      title="Palettes"
      meta={`${p.config.palettes.length} installed${updateCount ? ` · ${updateCount} update${updateCount === 1 ? '' : 's'}` : ''}`}
    >
      {locked && <p className="muted">Review the change to project.json above before changing palettes.</p>}
      {p.config.palettes.length > 0 && (
        <ul className="installed">
          {p.config.palettes.map((r) => (
            <li key={r.id}>
              <span>
                <strong>{find(r.id, r.version)?.palette.name ?? r.id}</strong>{' '}
                <code className="muted">
                  {r.id}@{r.version}
                </code>{' '}
                {updates.data
                  ?.filter((u) => u.paletteId === r.id)
                  .map((u) => (
                    <Chip key={u.available} tone="warn" title={`Available from ${u.from}`}>
                      {u.available} available{u.from === 'library' ? '' : ` in ${u.from}`}
                    </Chip>
                  ))}
              </span>
              <ConfirmButton
                label="Uninstall"
                confirm="Remove its commands from this project?"
                tone="secondary"
                disabled={locked || uninstall.isPending}
                onConfirm={() => uninstall.mutate(r.id)}
              />
            </li>
          ))}
        </ul>
      )}
      <div className="row wrap-row">
        <select id="install-palette" aria-label="Palette to install" value={choice} onChange={(e) => setChoice(e.target.value)} disabled={locked}>
          <option value="">Install a palette…</option>
          {library.data
            ?.filter((s) => !p.config.palettes.some((r) => r.id === s.palette.id && r.version === s.palette.version))
            .map((s) => (
              <option key={`${s.palette.id}@${s.palette.version}`} value={`${s.palette.id}@${s.palette.version}`}>
                {p.stack.suggestedPalettes.includes(s.palette.id) ? '★ ' : ''}
                {s.palette.name} ({s.palette.id}@{s.palette.version})
              </option>
            ))}
        </select>
        {p.stack.suggestedPalettes.length > 0 && <span className="muted small">★ fits this project's stack</span>}
      </div>
      {chosen && (
        <InstallPreview
          palette={chosen}
          previous={installedVersion ? find(installedVersion.id, installedVersion.version) : undefined}
          pending={install.isPending}
          onInstall={() => install.mutate({ id: chosen.palette.id, version: chosen.palette.version })}
        />
      )}
      <ErrorText error={install.error ?? uninstall.error} />
    </FoldSection>
  );
}

/** What the user approves by installing: every command, or for an update only what changed. */
function InstallPreview({
  palette: s,
  previous,
  pending,
  onInstall,
}: {
  palette: StoredPalette;
  previous: StoredPalette | undefined;
  pending: boolean;
  onInstall: () => void;
}) {
  const diff = diffPalettes(previous?.palette ?? null, s.palette);
  const show = previous
    ? s.palette.commands.filter((c) => diff.added.includes(c.id) || diff.changed.some((x) => x.id === c.id))
    : s.palette.commands;
  return (
    <div className="preview">
      <p>
        {previous ? (
          <>
            Update from {previous.palette.version} to {s.palette.version}: {diff.added.length} new, {diff.changed.length} changed,{' '}
            {diff.removed.length} removed.
          </>
        ) : (
          s.palette.description || `${s.palette.commands.length} commands`
        )}
      </p>
      <ul className="command-preview">
        {show.map((c) => {
          const change = diff.changed.find((x) => x.id === c.id);
          return (
            <li key={c.id}>
              <span className="row">
                <strong>{c.id}</strong>
                <Chip tone={c.approval === 'auto' ? 'ok' : c.approval === 'ask' ? 'warn' : 'bad'}>{c.approval}</Chip>
                {change?.needsReapproval && <Chip tone="warn">changed: {change.fields.join(', ')}</Chip>}
              </span>
              <Argv argv={c.exec} />
            </li>
          );
        })}
      </ul>
      <button type="button" className="primary" disabled={pending} onClick={onInstall}>
        {previous ? 'Approve update' : 'Install these commands'}
      </button>
    </div>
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

function RequestHistory({ projectId }: { projectId: string }) {
  const requests = useQuery({ queryKey: ['requests', projectId], queryFn: () => api.projectRequests(projectId) });
  if (!requests.data?.length) return null;
  const pending = requests.data.filter((r) => r.status === 'pending').length;
  return (
    <FoldSection id="requests" title="Command requests" meta={pending ? `${pending} pending` : String(requests.data.length)} attention={pending > 0}>
      <p className="muted small">Commands Claude asked for that no palette offered.</p>
      <ul className="library">
        {requests.data.map((r) => (
          <li key={r.id}>
            <div>
              <strong>{r.proposed.id}</strong> <RequestStatus status={r.status} />{' '}
              <span className="muted small">{time(r.createdAt)}</span>
              <div className="small">{r.reason}</div>
              <Argv argv={r.preview} />
              {r.approved && JSON.stringify(r.approved.exec) !== JSON.stringify(r.proposed.exec) && (
                <div className="small">
                  <span className="muted">Approved as</span> <Argv argv={r.approved.exec} />
                </div>
              )}
              {r.decisionNote && <div className="muted small">Your reason: {r.decisionNote}</div>}
            </div>
          </li>
        ))}
      </ul>
      <ErrorText error={requests.error} />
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
