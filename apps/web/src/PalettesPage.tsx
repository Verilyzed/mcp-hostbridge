import type { PalettePreview } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type PaletteInput } from './api';
import { Argv, Chip, ConfirmButton, ErrorText, time } from './ui';

export function PalettesPage() {
  const library = useQuery({ queryKey: ['palettes'], queryFn: api.palettes });
  const qc = useQueryClient();
  const remove = useMutation({
    mutationFn: (v: { id: string; version: string }) => api.removePalette(v.id, v.version),
    onSettled: () => qc.invalidateQueries(),
  });
  return (
    <div className="stack">
      <section>
        <h1>Palettes</h1>
        <p className="muted">
          A palette is a versioned set of host commands. Install palettes per project; an imported version never
          changes.
        </p>
      </section>
      <SourcesPanel />
      <ImportPanel />
      <section className="panel">
        <h2>Library</h2>
        <ul className="library">
          {library.data?.map((s) => (
            <li key={`${s.palette.id}@${s.palette.version}`}>
              <div>
                <strong>{s.palette.name}</strong>{' '}
                <code className="muted">
                  {s.palette.id}@{s.palette.version}
                </code>
                <div className="muted small">
                  {s.palette.commands.length} command{s.palette.commands.length === 1 ? '' : 's'} ·{' '}
                  {s.source === 'builtin' ? 'built in' : `imported from ${s.source}`} · {time(s.importedAt)}
                </div>
                {s.palette.description && <p className="small">{s.palette.description}</p>}
              </div>
              <span className="row">
                <a className="button secondary small" href={`/api/palettes/${s.palette.id}/${s.palette.version}`} download>
                  Export
                </a>
                <ConfirmButton
                  label="Remove"
                  confirm="Remove from the library?"
                  onConfirm={() => remove.mutate({ id: s.palette.id, version: s.palette.version })}
                />
              </span>
            </li>
          ))}
        </ul>
        <ErrorText error={library.error ?? remove.error} />
      </section>
    </div>
  );
}

function ImportPanel() {
  const qc = useQueryClient();
  const [mode, setMode] = useState<'paste' | 'file' | 'url'>('file');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [input, setInput] = useState<PaletteInput | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const preview = useMutation({ mutationFn: api.previewPalette });
  const doImport = useMutation({
    mutationFn: api.importPalette,
    onSuccess: () => {
      setInput(null);
      setText('');
      setUrl('');
      preview.reset();
      qc.invalidateQueries();
    },
  });
  const review = (next: PaletteInput) => {
    setInput(next);
    doImport.reset();
    preview.mutate(next);
  };

  return (
    <section className="panel">
      <h2>Import a palette</h2>
      <div className="tabs" role="tablist">
        {(['file', 'paste', 'url'] as const).map((m) => (
          <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? 'tab active' : 'tab'} onClick={() => setMode(m)}>
            {m === 'file' ? 'File' : m === 'paste' ? 'Paste JSON' : 'URL'}
          </button>
        ))}
      </div>
      {mode === 'file' && (
        <input
          id="palette-file"
          type="file"
          accept=".json,application/json"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (!file) return;
            file.text().then(
              (t) => {
                try {
                  setFileError(null);
                  review({ palette: JSON.parse(t), source: 'file' });
                } catch (err) {
                  setFileError(`${file.name} is not valid JSON: ${(err as Error).message}`);
                }
              },
              () => setFileError('Could not read the file'),
            );
          }}
        />
      )}
      {mode === 'paste' && (
        <div className="form">
          <textarea id="palette-json" rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder='{"schemaVersion": 1, "id": "…", …}' spellCheck={false} />
          <div>
            <button type="button" className="secondary" disabled={!text.trim()} onClick={() => review({ palette: text, source: 'clipboard' })}>
              Review
            </button>
          </div>
        </div>
      )}
      {mode === 'url' && (
        <span className="row">
          <input id="palette-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/ios-dev.hbpalette.json" />
          <button type="button" className="secondary" disabled={!url.startsWith('https://')} onClick={() => review({ url })}>
            Review
          </button>
        </span>
      )}
      {fileError && <p className="error">{fileError}</p>}
      <ErrorText error={preview.error} />
      {preview.data && input && (
        <Preview preview={preview.data} pending={doImport.isPending} onImport={() => doImport.mutate(input)} />
      )}
      {doImport.isSuccess && <p className="ok-text">Imported. Install it from a project's page.</p>}
      <ErrorText error={doImport.error} />
    </section>
  );
}

function Preview({ preview: pv, pending, onImport }: { preview: PalettePreview; pending: boolean; onImport: () => void }) {
  const p = pv.palette;
  return (
    <div className="preview">
      <h3>
        {p.name} <code className="muted">{p.id}@{p.version}</code>
      </h3>
      {pv.comparedTo && (
        <p className="muted small">
          Compared with {p.id}@{pv.comparedTo} in your library: {pv.diff.added.length} new, {pv.diff.changed.length} changed,{' '}
          {pv.diff.removed.length} removed.
        </p>
      )}
      {pv.warnings.length > 0 && (
        <ul className="warnings">
          {pv.warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <ul className="command-preview">
        {p.commands.map((c) => {
          const change = pv.diff.changed.find((x) => x.id === c.id);
          return (
            <li key={c.id}>
              <span className="row">
                <strong>{c.id}</strong>
                <Chip tone={c.approval === 'auto' ? 'ok' : c.approval === 'ask' ? 'warn' : 'bad'}>{c.approval}</Chip>
                {pv.diff.added.includes(c.id) && pv.comparedTo && <Chip tone="muted">new</Chip>}
                {change && <Chip tone={change.needsReapproval ? 'warn' : 'muted'}>changed: {change.fields.join(', ')}</Chip>}
              </span>
              <span className="muted small">{c.description}</span>
              <Argv argv={c.exec} />
            </li>
          );
        })}
      </ul>
      {pv.alreadyImported ? (
        <p className="muted">This exact version is already in your library.</p>
      ) : (
        <button type="button" className="primary" disabled={pending} onClick={onImport}>
          Import {p.id}@{p.version}
        </button>
      )}
    </div>
  );
}

function SourcesPanel() {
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
        A marketplace is a git repository or folder with palettes and an <code>index.json</code>. Updates are offered on
        each project, never applied automatically.
      </p>
      {sources.data?.map((s) => (
        <SourceRow key={s.id} source={s} />
      ))}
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
      <ErrorText error={add.error} />
    </section>
  );
}

function SourceRow({ source: s }: { source: import('@hostbridge/core').MarketplaceSource }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const entries = useQuery({ queryKey: ['source-entries', s.id], queryFn: () => api.sourceEntries(s.id), enabled: open });
  const refresh = useMutation({ mutationFn: () => api.refreshSource(s.id), onSettled: () => qc.invalidateQueries() });
  const remove = useMutation({ mutationFn: () => api.removeSource(s.id), onSettled: () => qc.invalidateQueries() });
  const [selected, setSelected] = useState<{ id: string; version: string } | null>(null);
  const preview = useQuery({
    queryKey: ['source-preview', s.id, selected?.id, selected?.version],
    queryFn: () => api.previewFromSource(s.id, selected as { id: string; version: string }),
    enabled: selected !== null,
  });
  const doImport = useMutation({
    mutationFn: () => api.importFromSource(s.id, selected as { id: string; version: string }),
    onSuccess: () => setSelected(null),
    onSettled: () => qc.invalidateQueries(),
  });
  return (
    <div className="source">
      <div className="section-head">
        <span>
          <strong>{s.name}</strong> <code className="muted path small">{s.location}</code>
          <div className="muted small">{s.lastRefreshedAt ? `updated ${time(s.lastRefreshedAt)}` : 'never updated'}</div>
        </span>
        <span className="row">
          <button type="button" className="secondary small" onClick={() => setOpen(!open)}>
            {open ? 'Hide' : 'Browse'}
          </button>
          <button type="button" className="secondary small" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
            {refresh.isPending ? 'Updating…' : 'Update'}
          </button>
          <ConfirmButton label="Remove" confirm="Remove this marketplace?" onConfirm={() => remove.mutate()} />
        </span>
      </div>
      {s.lastError && <p className="error">{s.lastError}</p>}
      {open && (
        <ul className="library">
          {entries.data?.map((e) => (
            <li key={`${e.id}@${e.version}`}>
              <div>
                <strong>{e.name}</strong> <code className="muted">{e.id}@{e.version}</code>{' '}
                {e.inLibrary && <Chip tone="muted">in library</Chip>}
                {e.newer && <Chip tone="warn">newer</Chip>}
                {e.description && <p className="small">{e.description}</p>}
              </div>
              {!e.inLibrary && (
                <button type="button" className="secondary small" onClick={() => setSelected({ id: e.id, version: e.version })}>
                  Review
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <ErrorText error={entries.error ?? refresh.error ?? remove.error ?? preview.error} />
      {selected && preview.data && <Preview preview={preview.data} pending={doImport.isPending} onImport={() => doImport.mutate()} />}
      <ErrorText error={doImport.error} />
    </div>
  );
}
