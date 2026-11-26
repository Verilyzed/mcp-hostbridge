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
