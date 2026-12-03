import type { MarketplaceSource } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api } from './api';
import { Chip, ConfirmButton, ErrorText, time } from './ui';

/**
 * Where palettes come from. HostBridge's own marketplace ships with it and is
 * on by default; teams can add a git repository or folder with an index.json.
 * Palettes are installed per project (Commands section), never here.
 */
export function MarketplacesPanel() {
  const qc = useQueryClient();
  const sources = useQuery({ queryKey: ['sources'], queryFn: api.sources });
  const [form, setForm] = useState({ name: '', kind: 'git' as 'git' | 'folder', location: '' });
  const add = useMutation({
    mutationFn: () => api.addSource(form),
    onSuccess: () => setForm({ name: '', kind: 'git', location: '' }),
    onSettled: () => qc.invalidateQueries(),
  });
  return (
    <section className="panel">
      <h2>Marketplaces</h2>
      <p className="muted">
        Palettes of host commands come from these. Install them on a project's page (<em>Commands → Add palette</em>). A team
        marketplace is a git repository or folder with palettes and an <code>index.json</code>.
      </p>
      <ul className="sources">
        {sources.data?.map((s) => (
          <SourceRow key={s.id} source={s} />
        ))}
      </ul>
      <form
        className="row wrap-row"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate();
        }}
      >
        <input id="source-name" aria-label="Marketplace name" placeholder="Team palettes" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required />
        <select id="source-kind" aria-label="Marketplace kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value as 'git' | 'folder' })}>
          <option value="git">Git repository</option>
          <option value="folder">Folder</option>
        </select>
        <input
          id="source-location"
          aria-label="Location"
          className="grow"
          placeholder={form.kind === 'git' ? 'git@github.com:team/hostbridge-palettes.git' : '/Users/you/palettes'}
          value={form.location}
          onChange={(e) => setForm({ ...form, location: e.target.value })}
          spellCheck={false}
          required
        />
        <button type="submit" className="secondary" disabled={add.isPending}>
          {add.isPending ? 'Adding…' : 'Add marketplace'}
        </button>
      </form>
      <ErrorText error={sources.error ?? add.error} />
    </section>
  );
}

function SourceRow({ source: s }: { source: MarketplaceSource }) {
  const qc = useQueryClient();
  const done = () => qc.invalidateQueries();
  const refresh = useMutation({ mutationFn: () => api.refreshSource(s.id), onSettled: done });
  const toggle = useMutation({ mutationFn: (on: boolean) => api.setSourceEnabled(s.id, on), onSettled: done });
  const remove = useMutation({ mutationFn: () => api.removeSource(s.id), onSettled: done });
  return (
    <li className={`source${s.enabled ? '' : ' off'}`}>
      <div className="section-head">
        <label className="toggle" htmlFor={`source-${s.id}`}>
          <input id={`source-${s.id}`} type="checkbox" checked={s.enabled} disabled={toggle.isPending} onChange={(e) => toggle.mutate(e.target.checked)} />
          <strong>{s.name}</strong>
          {s.builtin && <Chip tone="muted">ships with HostBridge</Chip>}
        </label>
        <span className="row">
          {s.kind === 'git' && (
            <button type="button" className="secondary small" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
              {refresh.isPending ? 'Updating…' : 'Update'}
            </button>
          )}
          {!s.builtin && <ConfirmButton label="Remove" confirm="Remove this marketplace? Installed palettes keep working." onConfirm={() => remove.mutate()} />}
        </span>
      </div>
      <div className="muted small">
        <code className="path">{s.location}</code> · {s.lastRefreshedAt ? `read ${time(s.lastRefreshedAt)}` : 'not read yet'}
        {!s.enabled && ' · off: not offered and no updates; installed palettes keep working'}
      </div>
      {s.lastError && <p className="error">{s.lastError}</p>}
      <ErrorText error={refresh.error ?? toggle.error ?? remove.error} />
    </li>
  );
}
