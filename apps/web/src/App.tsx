import type { ProjectView, WorktreeView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useEffect, useState } from 'react';
import { api } from './api';

/** Live updates: any domain event refreshes the project list. */
function useLiveUpdates() {
  const qc = useQueryClient();
  useEffect(() => {
    const source = new EventSource('/api/events');
    const refresh = () => qc.invalidateQueries({ queryKey: ['projects'] });
    for (const type of ['ProjectAdded', 'ProjectRemoved', 'WorktreeStateChanged', 'SandboxCreated', 'SandboxIsolationChecked']) {
      source.addEventListener(type, refresh);
    }
    return () => source.close();
  }, [qc]);
}

export function App() {
  useLiveUpdates();
  const provider = useQuery({ queryKey: ['provider'], queryFn: api.provider });
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });

  return (
    <main>
      <header>
        <h1>HostBridge</h1>
        {provider.data && (
          <span className={`chip ${provider.data.available ? 'ok' : 'bad'}`}>
            {provider.data.id} · {provider.data.available ? 'available' : 'not running'}
          </span>
        )}
      </header>

      <AddProject canPick={provider.data?.canPickFolder ?? false} disabled={provider.data?.available === false} />

      <section>
        <h2>Projects</h2>
        {projects.isLoading && <p className="muted">Loading…</p>}
        {projects.error && <p className="error">{projects.error.message}</p>}
        {projects.data?.length === 0 && <p className="muted">No projects yet. Add a folder above.</p>}
        {projects.data?.map((p) => <ProjectCard key={p.id} project={p} />)}
      </section>
    </main>
  );
}

function AddProject({ canPick, disabled }: { canPick: boolean; disabled: boolean }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [hostPath, setHostPath] = useState('');
  const add = useMutation({
    mutationFn: api.addProject,
    onSuccess: () => {
      setName('');
      setHostPath('');
      qc.invalidateQueries({ queryKey: ['projects'] });
    },
  });
  const pick = useMutation({
    mutationFn: api.pickFolder,
    onSuccess: ({ path }) => {
      if (!path) return;
      setHostPath(path);
      if (!name) setName(path.split('/').filter(Boolean).at(-1) ?? '');
    },
  });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    add.mutate({ name: name.trim(), hostPath: hostPath.trim() });
  };

  return (
    <section className="card">
      <h2>Add project</h2>
      <p className="muted">
        The folder is shared with a new, isolated sandbox at <code>/workspace</code>. Nothing else on this machine is
        visible to it.
      </p>
      <form onSubmit={submit} className="add">
        <label>
          Folder
          <span className="row">
            <input
              value={hostPath}
              onChange={(e) => {
                setHostPath(e.target.value);
                if (!name) setName(e.target.value.split('/').filter(Boolean).at(-1) ?? '');
              }}
              placeholder="/Users/you/dev/shop-app"
              spellCheck={false}
              required
            />
            {canPick && (
              <button type="button" className="secondary" onClick={() => pick.mutate()} disabled={pick.isPending}>
                {pick.isPending ? 'Choosing…' : 'Choose…'}
              </button>
            )}
          </span>
        </label>
        <label>
          Name
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="shop-app" required />
        </label>
        <button type="submit" disabled={add.isPending || disabled}>
          {add.isPending ? 'Adding…' : 'Add project'}
        </button>
      </form>
      {add.error && <p className="error">{add.error.message}</p>}
    </section>
  );
}

function ProjectCard({ project }: { project: ProjectView }) {
  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.removeProject(project.id),
    onSettled: () => qc.invalidateQueries({ queryKey: ['projects'] }),
  });
  const busy = project.worktrees.some((w) => w.state === 'creating' || w.state === 'deleting');

  return (
    <article className="card">
      <div className="title">
        <div>
          <h3>{project.name}</h3>
          <code className="muted">{project.hostPath}</code>
        </div>
        <button
          className="danger"
          disabled={busy || remove.isPending}
          onClick={() => {
            if (confirm(`Remove "${project.name}" and delete its sandbox? The folder itself is not touched.`)) remove.mutate();
          }}
        >
          {remove.isPending ? 'Removing…' : 'Remove'}
        </button>
      </div>
      {remove.error && <p className="error">{remove.error.message}</p>}
      {project.worktrees.map((w) => (
        <WorktreeRow key={w.id} worktree={w} />
      ))}
    </article>
  );
}

function WorktreeRow({ worktree: w }: { worktree: WorktreeView }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ['projects'] });
  const retry = useMutation({ mutationFn: () => api.retry(w.id), onSettled: refresh });
  const verify = useMutation({ mutationFn: () => api.verify(w.id), onSettled: refresh });
  const report = w.sandbox?.isolation;

  return (
    <div className="worktree">
      <div className="row spread">
        <span>
          <span className={`chip ${w.state}`}>{w.state}</span>{' '}
          {w.sandbox ? (
            <>
              sandbox <code>{w.sandbox.ref.name}</code> · <code>{w.sandbox.guestPath}</code>
            </>
          ) : (
            <span className="muted">no sandbox yet</span>
          )}
        </span>
        <span className="row">
          {w.state === 'ready' && (
            <button className="secondary" onClick={() => verify.mutate()} disabled={verify.isPending}>
              {verify.isPending ? 'Checking…' : 'Check isolation'}
            </button>
          )}
          {w.state === 'failed' && (
            <button onClick={() => retry.mutate()} disabled={retry.isPending}>
              Retry
            </button>
          )}
        </span>
      </div>
      {w.state === 'creating' && (
        <p className="muted">Creating sandbox… steps done: {w.completedSteps.join(', ') || 'none yet'}</p>
      )}
      {w.lastError && <p className="error">{w.lastError}</p>}
      {(retry.error || verify.error) && <p className="error">{(retry.error ?? verify.error)?.message}</p>}
      {report && (
        <details open={!report.ok}>
          <summary>
            Isolation {report.ok ? 'verified' : 'FAILED'} · {new Date(report.checkedAt).toLocaleString()}
          </summary>
          <ul className="checks">
            {report.checks.map((c) => (
              <li key={c.id} className={c.ok ? 'ok' : 'bad'}>
                <span aria-hidden>{c.ok ? '✓' : '✗'}</span> {c.detail}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
