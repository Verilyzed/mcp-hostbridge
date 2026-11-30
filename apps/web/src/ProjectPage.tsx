import { type CommandInfo, type CommandRun, diffPalettes, type ProjectView, type WorktreeView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type StoredPalette } from './api';
import { RequestStatus } from './Requests';
import { Argv, Chip, ConfirmButton, CopyText, ErrorText, PolicyChip, time } from './ui';

const stateTone = { ready: 'ok', creating: 'warn', deleting: 'warn', failed: 'bad' } as const;

export function ProjectPage({ id }: { id: string }) {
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

      {p.configDrift !== 'none' && <ConfigReview project={p} />}
      <WorktreesSection project={p} />
      <CommandsPanel project={p} />
      <PalettesPanel project={p} />
      <ClaudeLoginPanel project={p} />
      <RequestHistory projectId={p.id} />
      <AuditLog projectId={p.id} />
    </div>
  );
}

function WorktreesSection({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const [branch, setBranch] = useState('');
  const create = useMutation({
    mutationFn: () => api.createWorktree(p.id, branch.trim()),
    onSuccess: () => setBranch(''),
    onSettled: () => qc.invalidateQueries(),
  });
  return (
    <section className="stack">
      <div className="section-head">
        <h2>Worktrees</h2>
        <form
          className="row wrap-row"
          onSubmit={(e) => {
            e.preventDefault();
            if (branch.trim()) create.mutate();
          }}
        >
          <input
            id="new-branch"
            aria-label="Branch name for a new worktree"
            placeholder="feature/JIRA-123-login"
            value={branch}
            onChange={(e) => setBranch(e.target.value)}
            spellCheck={false}
          />
          <button type="submit" className="primary" disabled={!branch.trim() || create.isPending}>
            New worktree + sandbox
          </button>
        </form>
      </div>
      <ErrorText error={create.error} />
      {p.worktrees.map((w) => (
        <SandboxPanel key={w.id} project={p} worktree={w} />
      ))}
    </section>
  );
}

function DeleteWorktree({ worktree: w }: { worktree: WorktreeView }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const preview = useQuery({ queryKey: ['delete-preview', w.id], queryFn: () => api.deletePreview(w.id), enabled: open });
  const [choice, setChoice] = useState<{ deleteBranch: boolean; deleteRemoteBranch: boolean; discardChanges: boolean } | null>(null);
  const opts = choice ?? {
    deleteBranch: preview.data?.suggest.deleteBranch ?? false,
    deleteRemoteBranch: preview.data?.suggest.deleteRemoteBranch ?? false,
    discardChanges: false,
  };
  const del = useMutation({ mutationFn: () => api.deleteWorktree(w.id, opts), onSettled: () => qc.invalidateQueries() });
  if (!open) {
    return (
      <button type="button" className="danger" disabled={w.state === 'creating' || w.state === 'deleting'} onClick={() => setOpen(true)}>
        Delete worktree…
      </button>
    );
  }
  const i = preview.data?.inspection;
  const inspectionError = preview.data?.inspectionError ?? null;
  const losesWork = !!inspectionError || (!!i && (i.uncommitted.length > 0 || i.untracked.length > 0 || (opts.deleteBranch && i.unpushed > 0)));
  return (
    <div className="preview">
      <h3>Delete {w.branch}?</h3>
      {preview.isLoading && <p className="muted">Checking the worktree…</p>}
      {preview.data && i && (
        <>
          {inspectionError ? (
            <p className="error">
              Git could not check this worktree, so it is unknown what deleting would lose: <code>{inspectionError}</code>
            </p>
          ) : (
          <ul className="checks">
            <li className={i.uncommitted.length ? 'bad' : 'ok'}>
              <span aria-hidden="true">{i.uncommitted.length ? '✗' : '✓'}</span>{' '}
              {i.uncommitted.length ? `${i.uncommitted.length} uncommitted change(s)` : 'No uncommitted changes'}
              <FileList files={i.uncommitted} />
            </li>
            <li className={i.untracked.length ? 'bad' : 'ok'}>
              <span aria-hidden="true">{i.untracked.length ? '✗' : '✓'}</span>{' '}
              {i.untracked.length ? `${i.untracked.length} untracked file(s)` : 'No untracked files'}
              <FileList files={i.untracked} />
            </li>
            <li className={i.unpushed ? 'bad' : 'ok'}>
              <span aria-hidden="true">{i.unpushed ? '✗' : '✓'}</span>{' '}
              {i.unpushed ? `${i.unpushed} commit(s) only on this branch` : 'Every commit is on another branch or a remote'}
            </li>
            {i.merged ? (
              <li className="ok">
                <span aria-hidden="true">✓</span> Merged into the default branch
              </li>
            ) : (
              <li className="muted">
                <span aria-hidden="true">·</span> Not merged into the default branch
                {i.unpushed === 0 && ' (nothing is lost: its commits are on other branches or a remote)'}
              </li>
            )}
          </ul>
          )}
          {preview.data.activeRuns > 0 && <p className="error">A host command from this worktree is still running or waiting.</p>}
          <label className="toggle" htmlFor={`del-branch-${w.id}`}>
            <input id={`del-branch-${w.id}`} type="checkbox" checked={opts.deleteBranch} onChange={(e) => setChoice({ ...opts, deleteBranch: e.target.checked })} />
            Delete the local branch {w.branch}
          </label>
          <label className="toggle" htmlFor={`del-remote-${w.id}`}>
            <input
              id={`del-remote-${w.id}`}
              type="checkbox"
              disabled={!i.upstream}
              checked={opts.deleteRemoteBranch && !!i.upstream}
              onChange={(e) => setChoice({ ...opts, deleteRemoteBranch: e.target.checked })}
            />
            {i.upstream ? `Delete the remote branch ${i.upstream.remote}/${i.upstream.branch}` : 'No remote branch'}
          </label>
          {losesWork && (
            <label className="toggle error" htmlFor={`del-discard-${w.id}`}>
              <input id={`del-discard-${w.id}`} type="checkbox" checked={opts.discardChanges} onChange={(e) => setChoice({ ...opts, discardChanges: e.target.checked })} />
              {inspectionError ? 'Delete anyway (force), whatever is in it' : 'Discard the work listed above'}
            </label>
          )}
          <p className="muted small">The sandbox is deleted. The audit log keeps this worktree's command runs.</p>
          <div className="row">
            <button
              type="button"
              className="danger solid"
              disabled={del.isPending || preview.data.activeRuns > 0 || (losesWork && !opts.discardChanges)}
              onClick={() => del.mutate()}
            >
              {del.isPending ? 'Deleting…' : 'Delete worktree and sandbox'}
            </button>
            <button type="button" className="ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </>
      )}
      <ErrorText error={preview.error ?? del.error} />
    </div>
  );
}

function SandboxPanel({ worktree: w }: { project: ProjectView; worktree: WorktreeView }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries();
  const retry = useMutation({ mutationFn: () => api.retry(w.id), onSettled: refresh });
  const verify = useMutation({ mutationFn: () => api.verify(w.id), onSettled: refresh });
  const start = useMutation({ mutationFn: () => api.startSandbox(w.id), onSettled: refresh });
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.channels, refetchInterval: 5_000 });
  const channel = channels.data?.find((c) => c.worktreeId === w.id);
  const report = w.sandbox?.isolation;
  const steps = [...(w.isDefault ? [] : (['git.worktree'] as const)), 'sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap'] as const;
  const stepLabel = {
    'git.worktree': 'git worktree add',
    'sandbox.create': 'Create sandbox',
    'sandbox.start': 'Start',
    'sandbox.verify': 'Prove isolation',
    'sandbox.bootstrap': 'Install Claude Code',
  };

  return (
    <section className="panel">
      <div className="section-head">
        <h3 className="worktree-title">
          {w.isDefault ? 'Main folder' : <code>{w.branch}</code>} <code className="muted path small">{w.hostPath}</code>
        </h3>
        <span className="row">
          <Chip tone={stateTone[w.state]}>{w.state}</Chip>
          {w.state === 'ready' && (
            <Chip tone={channel?.state === 'connected' ? 'ok' : channel?.state === 'retrying' ? 'bad' : 'warn'} title={channel?.lastError ?? undefined}>
              agent link {channel?.state ?? 'down'}
              {channel?.state === 'connected' && channel.sessions > 0 ? ` · ${channel.sessions} session${channel.sessions === 1 ? '' : 's'}` : ''}
            </Chip>
          )}
        </span>
      </div>

      {(w.state === 'creating' || w.state === 'failed') && (
        <ol className="steps">
          {steps.map((s) => {
            const done = w.completedSteps.includes(s);
            const current = !done && steps.find((x) => !w.completedSteps.includes(x)) === s;
            return (
              <li key={s} className={done ? 'done' : current ? (w.state === 'failed' ? 'failed' : 'current') : ''}>
                {stepLabel[s]}
              </li>
            );
          })}
        </ol>
      )}
      {w.lastError && <p className="error">{w.lastError}</p>}
      {channel?.state === 'retrying' && channel.lastError && <p className="muted small">Agent link: {channel.lastError}</p>}

      {w.sandbox && (
        <dl className="facts">
          <dt>Machine</dt>
          <dd>
            <code>{w.sandbox.ref.name}</code>
          </dd>
          <dt>Folder in sandbox</dt>
          <dd>
            <code>{w.sandbox.guestPath}</code>
          </dd>
          {w.state === 'ready' && (
            <>
              <dt>Open Claude</dt>
              <dd>
                <CopyText text={`orb -m ${w.sandbox.ref.name} -w ${w.sandbox.guestPath} hostbridge-claude`} />
              </dd>
            </>
          )}
        </dl>
      )}

      {report && (
        <details open={!report.ok}>
          <summary>
            Isolation {report.ok ? 'proven' : 'FAILED'} <span className="muted small">· checked {time(report.checkedAt)}</span>
          </summary>
          <ul className="checks">
            {report.checks.map((c) => (
              <li key={c.id} className={c.ok ? 'ok' : 'bad'}>
                <span aria-hidden="true">{c.ok ? '✓' : '✗'}</span> {c.detail}
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="row">
        <a className="button secondary" href={`vscode://file${encodeURI(w.hostPath)}?windowId=_blank`}>
          Open in VS Code
        </a>
        {w.state === 'ready' && channel?.state !== 'connected' && (
          <button type="button" className="secondary" onClick={() => start.mutate()} disabled={start.isPending}>
            {start.isPending ? 'Starting…' : 'Start sandbox'}
          </button>
        )}
        {w.state === 'ready' && (
          <button type="button" className="secondary" onClick={() => verify.mutate()} disabled={verify.isPending}>
            {verify.isPending ? 'Checking…' : 'Check isolation again'}
          </button>
        )}
        {w.state === 'failed' && (
          <button type="button" className="primary" onClick={() => retry.mutate()} disabled={retry.isPending}>
            Retry
          </button>
        )}
      </div>
      <ErrorText error={retry.error ?? verify.error ?? start.error} />
      {!w.isDefault && <DeleteWorktree worktree={w} />}
    </section>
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
    <section className="panel">
      <div className="section-head">
        <h2>Host commands</h2>
        {(commands.data?.commands.length ?? 0) > 0 && (
          <a className="button secondary small" href={`/api/projects/${p.id}/export`} download>
            Export as palette
          </a>
        )}
      </div>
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
    </section>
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

  return (
    <section className="panel">
      <h2>Palettes</h2>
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
    </section>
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
};

function ClaudeLoginPanel({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const login = useQuery({ queryKey: ['claude-login'], queryFn: api.claudeLogin });
  const set = useMutation({ mutationFn: (shared: boolean) => api.setSharedLogin(p.id, shared), onSettled: () => qc.invalidateQueries() });
  return (
    <section className="panel">
      <h2>Claude login</h2>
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
    </section>
  );
}

function RequestHistory({ projectId }: { projectId: string }) {
  const requests = useQuery({ queryKey: ['requests', projectId], queryFn: () => api.projectRequests(projectId) });
  if (!requests.data?.length) return null;
  return (
    <section className="panel">
      <h2>Command requests</h2>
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
    </section>
  );
}

function AuditLog({ projectId }: { projectId: string }) {
  const runs = useQuery({ queryKey: ['runs', projectId], queryFn: () => api.runs(projectId) });
  return (
    <section className="panel">
      <h2>Audit log</h2>
      {runs.data?.length === 0 && <p className="muted">No commands have run yet.</p>}
      {(runs.data?.length ?? 0) > 0 && (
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
              {runs.data?.map((r) => (
                <tr key={r.id}>
                  <td className="nowrap small">{time(r.startedAt)}</td>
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
                    <Chip tone={decisionTone[r.decision]}>{r.decision}</Chip>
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
    </section>
  );
}

/** The files behind a count, so a surprising "uncommitted" can be checked. */
function FileList({ files }: { files: string[] }) {
  if (!files.length) return null;
  const shown = files.slice(0, 20);
  return (
    <details className="small">
      <summary>Show files</summary>
      <ul className="argv">
        {shown.map((f) => (
          <li key={f}>{f}</li>
        ))}
        {files.length > shown.length && <li className="muted">…and {files.length - shown.length} more</li>}
      </ul>
    </details>
  );
}
