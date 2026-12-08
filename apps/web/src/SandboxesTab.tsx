import type { ProjectView, SandboxAction, SandboxView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type ImpactView } from './api';
import { ModeBadge } from './modes';
import { projectHref } from './routes';
import { Chip, CopyText, ErrorText } from './ui';
import { deepLink } from './worktree-list';

const stateTone = { creating: 'warn', ready: 'ok', failed: 'bad' } as const;
const statusTone = { running: 'ok', stopped: 'muted', missing: 'bad', unknown: 'muted' } as const;

const useSandboxes = (projectId: string) => useQuery({ queryKey: ['sandboxes', projectId], queryFn: () => api.sandboxes(projectId), refetchInterval: 5_000 });

/** The project's sandboxes: a list, and a page per sandbox (`#/project/:id/sandboxes/:sandboxId`). */
export function SandboxesTab({ project: p, sub }: { project: ProjectView; sub?: string | null }) {
  const all = useSandboxes(p.id);
  if (sub) {
    const sandbox = all.data?.find((s) => s.id === sub);
    if (!sandbox) return <section className="panel">{all.isLoading ? <p className="muted">Loading…</p> : <p className="muted">This sandbox does not exist (any more). <a href={projectHref(p.id, 'sandboxes')}>Back to sandboxes</a></p>}</section>;
    return <SandboxPage project={p} sandbox={sandbox} />;
  }
  return <SandboxList project={p} sandboxes={all.data ?? []} />;
}

function SandboxList({ project: p, sandboxes }: { project: ProjectView; sandboxes: SandboxView[] }) {
  const qc = useQueryClient();
  const [keep, setKeep] = useState(true);
  const create = useMutation({ mutationFn: () => api.createSandbox(p.id, { mode: 'isolated', keep }), onSettled: () => qc.invalidateQueries() });
  return (
    <section className="panel" aria-label="Sandboxes">
      <div className="section-head">
        <h2>
          Sandboxes <span className="muted small">{sandboxes.length}</span>
        </h2>
        <span className="row">
          <label className="small">
            <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> Keep when its last worktree goes
          </label>
          <button type="button" className="primary" disabled={create.isPending} onClick={() => create.mutate()}>
            New isolated sandbox
          </button>
        </span>
      </div>
      <p className="muted small">
        A sandbox is the machine an agent works in. Several worktrees of one project can share an isolated sandbox: one clone, one folder per branch. Make an empty one to prepare it by
        hand, then create worktrees in it.
      </p>
      <ErrorText error={create.error} />
      {sandboxes.length === 0 && <p className="muted">No sandboxes yet. Make one here, or <a href={projectHref(p.id)}>create a worktree</a>, which gets one.</p>}
      {sandboxes.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Sandbox</th>
                <th>Mode</th>
                <th>State</th>
                <th>Isolation</th>
                <th>Worktrees</th>
              </tr>
            </thead>
            <tbody>
              {sandboxes.map((s) => (
                <tr key={s.id}>
                  <td>
                    <a href={projectHref(p.id, 'sandboxes', s.id)}>
                      <code>{s.ref.name}</code>
                    </a>
                    {s.keep && <Chip tone="muted" title="Stays when its last worktree is deleted">kept</Chip>}
                  </td>
                  <td>
                    <ModeBadge mode={s.mode} />
                  </td>
                  <td>
                    <StateChips sandbox={s} />
                  </td>
                  <td>
                    <IsolationChip sandbox={s} />
                  </td>
                  <td>{s.worktrees.length === 0 ? <span className="muted">none</span> : s.worktrees.map((w) => w.branch ?? 'main').join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function StateChips({ sandbox: s }: { sandbox: SandboxView }) {
  return (
    <>
      <Chip tone={stateTone[s.state]} title={s.lastError ?? undefined}>
        {s.state}
      </Chip>
      {s.state === 'ready' && <Chip tone={statusTone[s.status]}>{s.status}</Chip>}
    </>
  );
}

function IsolationChip({ sandbox: s }: { sandbox: SandboxView }) {
  if (s.isolation === null) return <Chip tone="muted">not checked</Chip>;
  return <Chip tone={s.isolation.ok ? 'ok' : 'bad'}>{s.isolation.ok ? 'proven' : 'violated'}</Chip>;
}

/** A signature of what an action reaches, to notice when it grew between the question and the answer. */
const reach = (i: ImpactView) => i.worktrees.map((w) => `${w.worktreeId}:${w.runningCommands}:${w.awaitingApproval}:${w.claudeSessions}`).join('|');

/**
 * Says what stop or delete would reach before it happens, read when it opens
 * and again when it is pressed; if the picture changed meanwhile, it shows the
 * new one and waits for another press.
 */
export function ImpactConfirm({ projectId, sandboxId, action, label, onDone, onCancel }: { projectId: string; sandboxId: string; action: SandboxAction; label: string; onDone: () => Promise<unknown>; onCancel: () => void }) {
  const impact = useQuery({ queryKey: ['impact', sandboxId, action], queryFn: () => api.sandboxImpact(projectId, sandboxId, action), gcTime: 0, staleTime: 0 });
  const [shown, setShown] = useState<ImpactView | null>(null);
  const [changed, setChanged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const view = shown ?? impact.data ?? null;
  const press = async () => {
    setBusy(true);
    setError(null);
    try {
      const fresh = await api.sandboxImpact(projectId, sandboxId, action);
      if (view && reach(fresh) !== reach(view)) {
        setShown(fresh);
        setChanged(true);
        return;
      }
      await onDone();
      onCancel();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };
  const active = view?.worktrees.filter((w) => w.runningCommands || w.awaitingApproval || w.claudeSessions) ?? [];
  return (
    <div className="panel confirm-impact" role="alertdialog" aria-label={`${label} sandbox`}>
      {impact.isLoading && <p className="muted">Checking what this reaches…</p>}
      <ErrorText error={impact.error ?? error} />
      {view && (
        <>
          <p>
            <strong>{label}</strong> <code>{view.sandboxName}</code> {action === 'stop' && 'stops it for all of its worktrees.'}
            {action === 'verify' && 'checks it again for all of its worktrees.'}
          </p>
          {changed && <p className="warn-text">Things changed while you were looking. This is the current picture; press again to go on.</p>}
          {view.blockedBy && <p className="warn-text">{view.blockedBy}</p>}
          {view.worktrees.length > 0 && (
            <ul className="small">
              {view.worktrees.map((w) => (
                <li key={w.worktreeId}>
                  <strong>{w.branch ?? 'main'}</strong>
                  {w.claudeSessions > 0 && ` · ${w.claudeSessions} Claude session${w.claudeSessions === 1 ? '' : 's'}`}
                  {w.runningCommands > 0 && ` · ${w.runningCommands} command${w.runningCommands === 1 ? '' : 's'} running`}
                  {w.awaitingApproval > 0 && ` · ${w.awaitingApproval} waiting for approval`}
                  {!w.claudeSessions && !w.runningCommands && !w.awaitingApproval && <span className="muted"> · idle</span>}
                </li>
              ))}
            </ul>
          )}
          {action !== 'delete' && active.length === 0 && view.worktrees.length > 0 && <p className="muted small">Nothing is running in it.</p>}
        </>
      )}
      <span className="row">
        <button type="button" className={action === 'delete' ? 'danger solid' : 'primary'} disabled={busy || impact.isLoading || !!view?.blockedBy} onClick={() => void press()}>
          {label}
        </button>
        <button type="button" className="ghost" onClick={onCancel}>
          Cancel
        </button>
      </span>
    </div>
  );
}

function SandboxPage({ project: p, sandbox: s }: { project: ProjectView; sandbox: SandboxView }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries();
  const [asking, setAsking] = useState<SandboxAction | null>(null);
  const start = useMutation({ mutationFn: () => api.startSandboxById(p.id, s.id), onSettled: refresh });
  const verify = useMutation({ mutationFn: () => api.verifySandbox(p.id, s.id), onSettled: refresh });
  const shell = useMutation({ mutationFn: () => api.setupShell(p.id, s.id), onSettled: refresh });
  const ready = s.state === 'ready';
  const running = s.status === 'running';
  const stopAction = (action: SandboxAction) => async () => {
    if (action === 'stop') await api.stopSandboxById(p.id, s.id);
    else if (action === 'verify') await verify.mutateAsync();
    else {
      await api.deleteSandbox(p.id, s.id);
      window.location.hash = projectHref(p.id, 'sandboxes');
    }
    await refresh();
  };
  return (
    <section className="panel" aria-label={`Sandbox ${s.ref.name}`}>
      <div className="section-head">
        <h2>
          <a href={projectHref(p.id, 'sandboxes')} className="muted">
            Sandboxes
          </a>{' '}
          / <code>{s.ref.name}</code>
        </h2>
        <span>
          <ModeBadge mode={s.mode} /> <StateChips sandbox={s} /> <IsolationChip sandbox={s} />
        </span>
      </div>
      {s.lastError && <p className="warn-text">{s.lastError}</p>}
      <p className="row">
        {ready && !running && (
          <button type="button" className="primary" disabled={start.isPending} onClick={() => start.mutate()}>
            Start
          </button>
        )}
        {ready && running && (
          <button type="button" className="secondary" onClick={() => setAsking('stop')}>
            Stop
          </button>
        )}
        {ready && running && (
          <button type="button" className="secondary" onClick={() => setAsking('verify')}>
            Verify isolation
          </button>
        )}
        {ready && running && (
          <button type="button" className="secondary" title="A root shell in the sandbox, to install what every worktree here needs" disabled={shell.isPending} onClick={() => shell.mutate()}>
            Setup shell (root)
          </button>
        )}
        <button type="button" className="danger" onClick={() => setAsking('delete')}>
          Delete
        </button>
      </p>
      <ErrorText error={start.error ?? shell.error ?? verify.error} />
      {verify.data && (
        <p className={verify.data.ok ? 'small' : 'warn-text small'}>
          {verify.data.ok ? 'Isolation proven: the sandbox sees only /workspace.' : 'Isolation violated. The sandbox was stopped and its worktrees were taken out of service.'}
        </p>
      )}
      {shell.data && (
        <div className="small">
          <p>
            Run this in a terminal on your Mac. It opens a shell as <strong>root</strong>; what you install here is there for every worktree in this sandbox. HostBridge cannot see when
            you close it, so it checks isolation again on the next <em>Start</em> or <em>Verify</em>.
          </p>
          <CopyText text={shell.data.argv.join(' ')} />
        </div>
      )}
      {asking && (
        <ImpactConfirm
          projectId={p.id}
          sandboxId={s.id}
          action={asking}
          label={asking === 'stop' ? 'Stop' : asking === 'verify' ? 'Verify' : 'Delete'}
          onDone={stopAction(asking)}
          onCancel={() => setAsking(null)}
        />
      )}
      <h3>Worktrees</h3>
      {s.worktrees.length === 0 ? (
        <p className="muted small">None yet. Create a worktree and pick this sandbox under <em>Options</em>.</p>
      ) : (
        <ul>
          {s.worktrees.map((w) => (
            <li key={w.id}>
              <a href={deepLink(p.id, w.id)}>{w.branch ?? 'main'}</a> <code className="muted">{w.guestPath}</code> {w.state !== 'ready' && <Chip tone={w.state === 'failed' ? 'bad' : 'warn'}>{w.state}</Chip>}
            </li>
          ))}
        </ul>
      )}
      <p className="muted small">
        {s.keep ? 'Kept: it stays when its last worktree is deleted.' : 'It goes with its last worktree.'} Deleting a sandbox needs it empty; delete its worktrees one by one, each with its own check for unpushed work.
      </p>
    </section>
  );
}
