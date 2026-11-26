import type { ProjectView, ProviderInfo } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api } from './api';
import { Chip, ErrorText } from './ui';

export function ProjectsPage({ provider }: { provider: ProviderInfo | undefined }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.channels, refetchInterval: 5_000 });
  const reconcile = useQuery({ queryKey: ['reconcile'], queryFn: api.reconcile, refetchInterval: 60_000 });
  return (
    <>
      {(reconcile.data?.length ?? 0) > 0 && (
        <section className="panel attention">
          <h2>Things HostBridge did not expect</h2>
          <p className="muted small">Nothing was changed automatically. Clean these up or retry from the project page.</p>
          <ul>
            {reconcile.data?.map((f) => (
              <li key={f.detail}>{f.detail}</li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <div className="section-head">
          <h1>Projects</h1>
        </div>
        {projects.isLoading && <p className="muted">Loading…</p>}
        <ErrorText error={projects.error} />
        {projects.data?.length === 0 && (
          <p className="muted">No projects yet. Add a folder below to get an isolated sandbox for it.</p>
        )}
        <ul className="project-list">
          {projects.data?.map((p) => (
            <ProjectRow key={p.id} project={p} connected={channels.data?.some((c) => c.projectId === p.id && c.state === 'connected') ?? false} />
          ))}
        </ul>
      </section>
      <AddProject canPick={provider?.canPickFolder ?? false} disabled={provider?.available === false} />
    </>
  );
}

const stateTone = { ready: 'ok', creating: 'warn', deleting: 'warn', failed: 'bad' } as const;

function ProjectRow({ project: p, connected }: { project: ProjectView; connected: boolean }) {
  const wt = p.worktrees[0];
  return (
    <li>
      <a href={`#/project/${p.id}`} className="project-row">
        <span className="project-name">{p.name}</span>
        <code className="muted path">{p.hostPath}</code>
        <span className="row">
          {wt && <Chip tone={stateTone[wt.state]}>{wt.state}</Chip>}
          {wt?.state === 'ready' && <Chip tone={connected ? 'ok' : 'muted'}>{connected ? 'agent link up' : 'agent link down'}</Chip>}
          {p.worktrees.length > 1 && (
            <span className="muted small">
              +{p.worktrees.length - 1} worktree{p.worktrees.length === 2 ? '' : 's'}
            </span>
          )}
          {p.configDrift !== 'none' && <Chip tone="warn">project.json changed</Chip>}
          <span className="muted small">
            {p.config.palettes.length} palette{p.config.palettes.length === 1 ? '' : 's'}
          </span>
        </span>
      </a>
    </li>
  );
}

function AddProject({ canPick, disabled }: { canPick: boolean; disabled: boolean }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [hostPath, setHostPath] = useState('');
  const add = useMutation({
    mutationFn: api.addProject,
    onSuccess: (p) => {
      setName('');
      setHostPath('');
      qc.invalidateQueries();
      location.hash = `#/project/${p.id}`;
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
    <section className="panel">
      <h2>Add a project</h2>
      <p className="muted">
        HostBridge creates an isolated sandbox that sees only this folder, at <code>/workspace</code>, installs Claude
        Code in it and connects it to the commands you allow.
      </p>
      <form onSubmit={submit} className="form">
        <label htmlFor="add-path">Folder</label>
        <span className="row">
          <input
            id="add-path"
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
        <label htmlFor="add-name">Name</label>
        <input id="add-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="shop-app" required />
        <div>
          <button type="submit" className="primary" disabled={add.isPending || disabled}>
            {add.isPending ? 'Adding…' : 'Add project'}
          </button>
        </div>
      </form>
      <ErrorText error={add.error} />
    </section>
  );
}
