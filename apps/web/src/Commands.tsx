import type { CommandInfo, CommandOverride, InstalledPalette, PaletteUpdate, ProjectView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { api, type PaletteChoice } from './api';
import { PaletteBrowser } from './PaletteBrowser';
import { RequestStatus } from './Requests';
import { useStored } from './storage';
import { Argv, Chip, ConfirmButton, ErrorText, FoldSection, PolicyChip, time } from './ui';

const PROJECT = 'project';

/**
 * Everything the agent can run on this Mac (mounted worktrees), in one place:
 * grouped by palette, then the project's own commands. Per command: on/off,
 * approval, Run. Per palette: where it is from, updates, remove. Add palette
 * opens the marketplace browser.
 */
export function CommandsSection({ project: p }: { project: ProjectView }) {
  const qc = useQueryClient();
  const commands = useQuery({ queryKey: ['commands', p.id], queryFn: () => api.commands(p.id) });
  const installed = useQuery({ queryKey: ['installed', p.id], queryFn: () => api.installed(p.id) });
  const updates = useQuery({ queryKey: ['updates', p.id], queryFn: () => api.updates(p.id) });
  const [browsing, setBrowsing] = useState<{ initial?: PaletteChoice } | null>(null);
  const setMcp = useMutation({ mutationFn: (v: boolean) => api.setMcp(p.id, v), onSettled: () => qc.invalidateQueries() });
  const locked = p.configDrift !== 'none';
  const all = commands.data?.commands ?? [];
  const own = all.filter((c) => c.paletteId === PROJECT);
  const updateCount = updates.data?.length ?? 0;

  return (
    <FoldSection
      id="commands"
      title="Commands"
      meta={`${all.length} command${all.length === 1 ? '' : 's'} · ${p.config.palettes.length} palette${p.config.palettes.length === 1 ? '' : 's'}${updateCount ? ` · ${updateCount} update${updateCount === 1 ? '' : 's'}` : ''}`}
      attention={(commands.data?.problems.length ?? 0) > 0 || updateCount > 0}
      actions={
        <span className="row">
          <button type="button" className="primary small" disabled={locked} onClick={() => setBrowsing({})}>
            Add palette
          </button>
          {all.length > 0 && (
            <a className="button secondary small" href={`/api/projects/${p.id}/export`} download>
              Export
            </a>
          )}
        </span>
      }
    >
      <p className="muted small">
        Host commands run on this Mac for mounted worktrees (isolated ones have none). The agent sees each as a tool; ones that ask wait for your OK.
      </p>
      {locked && <p className="muted">Review the change to project.json above before changing commands.</p>}
      {commands.data?.problems.map((m) => (
        <p key={m} className="error">
          {m}
        </p>
      ))}
      {browsing && <PaletteBrowser project={p} initial={browsing.initial} onClose={() => setBrowsing(null)} />}
      {all.length === 0 && !browsing && (
        <p className="muted">
          No commands yet. <em>Add palette</em> offers ready-made ones (Flutter, Melos, Docker…), or Claude can ask for one it needs.
        </p>
      )}
      {installed.data?.map((ip) => (
        <PaletteGroup
          key={ip.ref.id}
          project={p}
          installed={ip}
          update={updates.data?.find((u) => u.paletteId === ip.ref.id)}
          commands={all.filter((c) => c.paletteId === ip.ref.id)}
          locked={locked}
          onReviewUpdate={(u) => setBrowsing({ initial: { sourceId: u.sourceId, id: u.paletteId, version: u.available } })}
        />
      ))}
      {own.length > 0 && (
        <FoldGroup
          storeKey={`commands-open:${p.id}:${PROJECT}`}
          title={<strong>Project commands</strong>}
          meta={`${own.length} · approved from Claude's requests, or written into project.json`}
        >
          <CommandTable project={p} commands={own} locked={locked} />
        </FoldGroup>
      )}
      <RequestHistory projectId={p.id} />
      <label className="toggle" htmlFor="mcp-command-tools">
        <input id="mcp-command-tools" type="checkbox" checked={p.config.mcp.commandTools} disabled={locked || setMcp.isPending} onChange={(e) => setMcp.mutate(e.target.checked)} />
        Show each command to the agent as its own tool (recommended; otherwise only through <code>run_command</code>)
      </label>
      <ErrorText error={commands.error ?? installed.error ?? setMcp.error} />
    </FoldSection>
  );
}

function PaletteGroup({
  project: p,
  installed: ip,
  update,
  commands,
  locked,
  onReviewUpdate,
}: {
  project: ProjectView;
  installed: InstalledPalette;
  update: PaletteUpdate | undefined;
  commands: CommandInfo[];
  locked: boolean;
  onReviewUpdate: (u: PaletteUpdate) => void;
}) {
  const qc = useQueryClient();
  const uninstall = useMutation({ mutationFn: () => api.uninstall(p.id, ip.ref.id), onSettled: () => qc.invalidateQueries() });
  const asking = commands.filter((c) => c.policy.decision === 'ask').length;
  return (
    <FoldGroup
      storeKey={`commands-open:${p.id}:${ip.ref.id}`}
      attention={ip.problem !== null}
      title={<strong>{ip.palette?.name ?? ip.ref.id}</strong>}
      meta={`${commands.length} command${commands.length === 1 ? '' : 's'}${asking ? ` (${asking} ask first)` : ''} · ${ip.ref.id} ${ip.ref.version} · ${ip.sourceName}`}
      actions={
        <>
          {update && (
            <button type="button" className="chip tone-warn as-button" disabled={locked} onClick={() => onReviewUpdate(update)}>
              {update.available} available: review
            </button>
          )}
          <ConfirmButton label="Remove" confirm="Remove its commands from this project?" tone="secondary" disabled={locked || uninstall.isPending} onConfirm={() => uninstall.mutate()} />
        </>
      }
    >
      {ip.palette?.description && <p className="muted small">{ip.palette.description}</p>}
      {ip.problem && <p className="error small">{ip.problem}</p>}
      {commands.length > 0 && <CommandTable project={p} commands={commands} locked={locked} />}
      <ErrorText error={uninstall.error} />
    </FoldGroup>
  );
}

/**
 * One palette (or the project's own commands) as a foldable group: folded it
 * is one line with what matters (count, version, source, update); the state
 * is remembered per project. Buttons in the header act without folding.
 */
function FoldGroup({
  storeKey,
  title,
  meta,
  actions,
  attention = false,
  children,
}: {
  storeKey: string;
  title: ReactNode;
  meta: string;
  actions?: ReactNode;
  attention?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useStored(storeKey, false);
  return (
    <details className={`palette-group${attention ? ' attention' : ''}`} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className="fold-title">
          {title} <span className="muted small">{meta}</span>
        </span>
        {actions && (
          // Clicks on these buttons must not fold the group.
          <span className="row fold-actions" onClick={(e) => e.preventDefault()} onKeyDown={(e) => e.stopPropagation()}>
            {actions}
          </span>
        )}
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

function CommandTable({ project: p, commands, locked }: { project: ProjectView; commands: CommandInfo[]; locked: boolean }) {
  return (
    <div className="table-wrap">
      <table className="commands">
        <thead>
          <tr>
            <th>Command</th>
            <th>Now</th>
            <th>Approval</th>
            <th>On</th>
            <th aria-label="Run" />
          </tr>
        </thead>
        <tbody>
          {commands.map((c) => (
            <CommandRow key={c.id} project={p} command={c} override={p.config.overrides[c.id]} locked={locked} />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CommandRow({ project: p, command: c, override, locked }: { project: ProjectView; command: CommandInfo; override: CommandOverride | undefined; locked: boolean }) {
  const qc = useQueryClient();
  const [running, setRunning] = useState(false);
  const save = useMutation({ mutationFn: (next: CommandOverride | null) => api.setOverride(p.id, c.id, next), onSettled: () => qc.invalidateQueries() });
  const remove = useMutation({ mutationFn: () => api.removeProjectCommand(p.id, c.id), onSettled: () => qc.invalidateQueries() });
  const own = c.paletteId === PROJECT;
  const update = (patch: Partial<CommandOverride>) => {
    const next = { ...(override ?? {}), ...patch };
    for (const k of Object.keys(next) as (keyof typeof next)[]) if (next[k] === undefined) delete next[k];
    save.mutate(Object.keys(next).length ? next : null);
  };
  return (
    <>
      <tr className={override?.disabled ? 'off' : undefined}>
        <td>
          <strong>{c.id}</strong> {c.kind === 'background' && <Chip tone="muted">keeps running</Chip>}
          <div className="muted small">{c.description}</div>
          <Argv argv={c.exec} />
          {own && <ConfirmButton label="Remove" confirm={`Remove ${c.id} from the project?`} disabled={locked || remove.isPending} onConfirm={() => remove.mutate()} />}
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
            onChange={(e) => update({ approval: (e.target.value || undefined) as CommandOverride['approval'] })}
          >
            <option value="">{own ? 'As approved' : `Palette default (${c.approval})`}</option>
            <option value="auto">Run without asking</option>
            <option value="ask">Ask every time</option>
            <option value="deny">Never run</option>
          </select>
        </td>
        <td>
          <input id={`enabled-${c.id}`} type="checkbox" aria-label={`Enable ${c.id}`} checked={!override?.disabled} disabled={locked || save.isPending} onChange={(e) => update({ disabled: e.target.checked ? undefined : true })} />
        </td>
        <td>
          <button type="button" className="secondary small" disabled={c.policy.decision === 'deny' || override?.disabled === true} onClick={() => setRunning(!running)}>
            {running ? 'Close' : 'Run…'}
          </button>
        </td>
      </tr>
      {running && (
        <tr className="run-row">
          <td colSpan={5}>
            <RunForm project={p} command={c} onDone={() => setRunning(false)} />
          </td>
        </tr>
      )}
    </>
  );
}

interface FieldSchema {
  type?: string;
  enum?: string[];
  description?: string;
  default?: unknown;
}

/** Runs a command yourself in one mounted worktree (no approval: you started it; it is in the audit log). */
function RunForm({ project: p, command: c, onDone }: { project: ProjectView; command: CommandInfo; onDone: () => void }) {
  const qc = useQueryClient();
  const worktrees = p.worktrees.filter((w) => w.mode === 'mounted' && w.state === 'ready');
  const [worktreeId, setWorktreeId] = useState(worktrees[0]?.id ?? '');
  const props = ((c.inputSchema as { properties?: Record<string, FieldSchema> }).properties ?? {}) as Record<string, FieldSchema>;
  const required = new Set((c.inputSchema as { required?: string[] }).required ?? []);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const run = useMutation({
    mutationFn: () => api.runCommand(worktreeId, c.id, values),
    onSuccess: (r) => {
      qc.invalidateQueries();
      if (r.kind === 'background') onDone();
    },
  });
  if (worktrees.length === 0) return <p className="muted small">No mounted worktree is ready to run it in.</p>;
  return (
    <form
      className="run-form row wrap-row"
      onSubmit={(e) => {
        e.preventDefault();
        run.mutate();
      }}
    >
      <label>
        <span className="muted small">In</span>{' '}
        <select value={worktreeId} onChange={(e) => setWorktreeId(e.target.value)} aria-label="Worktree to run in">
          {worktrees.map((w) => (
            <option key={w.id} value={w.id}>
              {w.branch ?? 'main folder'}
            </option>
          ))}
        </select>
      </label>
      {Object.entries(props).map(([name, f]) => (
        <label key={name} title={f.description}>
          <span className="muted small">
            {name}
            {required.has(name) ? '' : ' (optional)'}
          </span>{' '}
          {f.type === 'boolean' ? (
            <input type="checkbox" checked={values[name] === true} onChange={(e) => setValues({ ...values, [name]: e.target.checked })} />
          ) : f.enum ? (
            <select value={String(values[name] ?? f.default ?? '')} onChange={(e) => setValues({ ...values, [name]: e.target.value || undefined })}>
              {!required.has(name) && <option value="">—</option>}
              {f.enum.map((v) => (
                <option key={v} value={v}>
                  {v}
                </option>
              ))}
            </select>
          ) : (
            <input
              type={f.type === 'integer' ? 'number' : 'text'}
              placeholder={f.default !== undefined ? String(f.default) : ''}
              value={String(values[name] ?? '')}
              onChange={(e) => setValues({ ...values, [name]: e.target.value === '' ? undefined : f.type === 'integer' ? Number(e.target.value) : e.target.value })}
            />
          )}
        </label>
      ))}
      <button type="submit" className="primary small" disabled={run.isPending}>
        {run.isPending ? (c.kind === 'background' ? 'Starting…' : 'Running…') : 'Run'}
      </button>
      {run.data && run.data.kind !== 'background' && (
        <span className={run.data.exitCode === 0 ? 'ok-text small' : 'error small'}>
          exit {run.data.exitCode} · output in the audit log
        </span>
      )}
      <ErrorText error={run.error} />
    </form>
  );
}

/** Commands Claude asked for that no palette offered (decisions happen at the top of the page). */
function RequestHistory({ projectId }: { projectId: string }) {
  const requests = useQuery({ queryKey: ['requests', projectId], queryFn: () => api.projectRequests(projectId) });
  if (!requests.data?.length) return null;
  const pending = requests.data.filter((r) => r.status === 'pending').length;
  return (
    <details className="requests" open={pending > 0}>
      <summary>
        Requests from Claude <span className="muted small">{pending ? `${pending} waiting at the top of the page` : requests.data.length}</span>
      </summary>
      <ul className="library">
        {requests.data.map((r) => (
          <li key={r.id}>
            <div>
              <strong>{r.proposed.id}</strong> <RequestStatus status={r.status} /> <span className="muted small">{time(r.createdAt)}</span>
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
    </details>
  );
}
