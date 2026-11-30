import type { ProjectView, ProviderInfo } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api, type ChannelStatus } from './api';
import { useStored } from './storage';
import { Chip, ErrorText, Highlight } from './ui';
import { matchesText } from './worktree-list';

export function ProjectsPage({ provider }: { provider: ProviderInfo | undefined }) {
  const projects = useQuery({ queryKey: ['projects'], queryFn: api.projects });
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.channels, refetchInterval: 5_000 });
  const reconcile = useQuery({ queryKey: ['reconcile'], queryFn: api.reconcile, refetchInterval: 60_000 });
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: api.approvals, refetchInterval: 15_000 });
  const requests = useQuery({ queryKey: ['requests'], queryFn: api.requests, refetchInterval: 15_000 });
  const [query, setQuery] = useStored('project-search', '');
  const all = projects.data ?? [];
  const shown = all.filter((p) => matchesText([p.name, p.hostPath, ...p.worktrees.map((w) => w.branch ?? '')].join(' '), query));
  const waitingFor = (id: string) =>
    (approvals.data ?? []).filter((a) => a.projectId === id).length + (requests.data ?? []).filter((r) => r.projectId === id).length;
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
          {all.length > 1 && (
            <input
              id="project-search"
              type="search"
              className="search"
              aria-label="Search projects by name, folder or branch"
              placeholder="Search projects, folders, branches"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery('');
              }}
              spellCheck={false}
            />
          )}
        </div>
        {projects.isLoading && <p className="muted">Loading…</p>}
        <ErrorText error={projects.error} />
        {projects.data?.length === 0 && (
          <p className="muted">No projects yet. Add a folder below to get an isolated sandbox for it.</p>
        )}
        {query.trim() !== '' && shown.length === 0 && all.length > 0 && <p className="muted">No project matches “{query.trim()}”.</p>}
        <ul className="project-list">
          {shown.map((p) => (
            <ProjectRow key={p.id} project={p} channels={channels.data ?? []} waiting={waitingFor(p.id)} query={query} />
          ))}
        </ul>
      </section>
      <AddProject canPick={provider?.canPickFolder ?? false} disabled={provider?.available === false} />
    </>
  );
}

const stateTone = { ready: 'ok', creating: 'warn', deleting: 'warn', failed: 'bad' } as const;

function ProjectRow({ project: p, channels, waiting, query }: { project: ProjectView; channels: ChannelStatus[]; waiting: number; query: string }) {
  const main = p.worktrees.find((w) => w.isDefault) ?? p.worktrees[0];
  const branches = p.worktrees.filter((w) => !w.isDefault).length;
  const running = channels.filter((c) => c.projectId === p.id && c.state === 'connected').length;
  const failed = p.worktrees.filter((w) => w.state === 'failed').length;
  return (
    <li>
      <a href={`#/project/${p.id}`} className="project-row">
        <span className="project-name">
          <Highlight text={p.name} query={query} />
        </span>
        <code className="muted path">
          <Highlight text={p.hostPath} query={query} />
        </code>
        <span className="row wrap-row">
          {main && main.state !== 'ready' && <Chip tone={stateTone[main.state]}>{main.state}</Chip>}
          {waiting > 0 && <Chip tone="warn">{waiting} waiting</Chip>}
          {failed > 0 && <Chip tone="bad">{failed} failed</Chip>}
          <Chip tone={running ? 'ok' : 'muted'}>
            {running} running
          </Chip>
          <span className="muted small">
            {branches} worktree{branches === 1 ? '' : 's'}
          </span>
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
