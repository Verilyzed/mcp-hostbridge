import type { CatalogEntry, PalettePreview, ProjectView } from '@hostbridge/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type PaletteChoice } from './api';
import { Argv, Chip, ErrorText } from './ui';

/**
 * Adds palettes to a project: everything the enabled marketplaces offer
 * (suggested for this project's stack first), or one file. Nothing is
 * installed before the user has seen every command it adds or changes.
 */
export function PaletteBrowser({ project: p, initial, onClose }: { project: ProjectView; initial?: PaletteChoice; onClose: () => void }) {
  const [tab, setTab] = useState<'market' | 'file'>('market');
  const [choice, setChoice] = useState<PaletteChoice | null>(initial ?? null);
  return (
    <div className="browser panel">
      <div className="section-head">
        <h3>Add a palette</h3>
        <button type="button" className="ghost small" onClick={onClose}>
          Close
        </button>
      </div>
      {choice ? (
        <ReviewInstall project={p} choice={choice} onBack={() => setChoice(null)} onDone={onClose} />
      ) : (
        <>
          <div className="tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === 'market'} className={tab === 'market' ? 'tab active' : 'tab'} onClick={() => setTab('market')}>
              Marketplaces
            </button>
            <button type="button" role="tab" aria-selected={tab === 'file'} className={tab === 'file' ? 'tab active' : 'tab'} onClick={() => setTab('file')}>
              File or URL
            </button>
          </div>
          {tab === 'market' ? <Catalog project={p} onPick={setChoice} /> : <FileChoice onPick={setChoice} />}
        </>
      )}
    </div>
  );
}

function Catalog({ project: p, onPick }: { project: ProjectView; onPick: (c: PaletteChoice) => void }) {
  const catalog = useQuery({ queryKey: ['catalog', p.id], queryFn: () => api.catalog(p.id) });
  const [query, setQuery] = useState('');
  const q = query.trim().toLowerCase();
  const shown = (catalog.data?.entries ?? []).filter((e) => !q || `${e.name} ${e.id} ${e.description}`.toLowerCase().includes(q));
  return (
    <>
      <input id="catalog-search" type="search" aria-label="Search palettes" placeholder="Search palettes (flutter, melos, docker…)" value={query} onChange={(e) => setQuery(e.target.value)} />
      {catalog.isLoading && <p className="muted">Reading marketplaces…</p>}
      {catalog.data?.problems.map((m) => (
        <p key={m} className="error small">
          {m}
        </p>
      ))}
      <ul className="catalog">
        {shown.map((e) => (
          <CatalogRow key={`${e.sourceId}:${e.id}`} entry={e} onPick={onPick} />
        ))}
        {catalog.data && shown.length === 0 && <li className="muted">Nothing matches. Marketplaces are set up under Settings.</li>}
      </ul>
      <ErrorText error={catalog.error} />
    </>
  );
}

function CatalogRow({ entry: e, onPick }: { entry: CatalogEntry; onPick: (c: PaletteChoice) => void }) {
  const installed = e.installedVersion !== null;
  return (
    <li>
      <div>
        <strong>{e.name}</strong> <code className="muted small">{e.id}@{e.version}</code>{' '}
        {e.suggested && <Chip tone="ok">fits this project</Chip>}
        {installed && !e.newer && <Chip tone="muted">installed</Chip>}
        {e.newer && <Chip tone="warn">update from {e.installedVersion}</Chip>}
        <div className="muted small">
          {e.description} · from {e.sourceName}
        </div>
      </div>
      {(!installed || e.newer) && (
        <button type="button" className="secondary small" onClick={() => onPick({ sourceId: e.sourceId, id: e.id, version: e.version })}>
          {e.newer ? 'Review update' : 'Review'}
        </button>
      )}
    </li>
  );
}

function FileChoice({ onPick }: { onPick: (c: PaletteChoice) => void }) {
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [fileError, setFileError] = useState<string | null>(null);
  return (
    <div className="form">
      <p className="muted small">For a palette that is in no marketplace. Teammates then need the same file.</p>
      <input
        id="palette-file"
        type="file"
        accept=".json,application/json"
        aria-label="Palette file"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (!file) return;
          file.text().then(
            (t) => {
              try {
                setFileError(null);
                onPick({ palette: JSON.parse(t), source: 'file' });
              } catch (err) {
                setFileError(`${file.name} is not valid JSON: ${(err as Error).message}`);
              }
            },
            () => setFileError('Could not read the file'),
          );
        }}
      />
      <span className="row">
        <input id="palette-url" className="grow" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/flutter.hbpalette.json" aria-label="Palette URL" />
        <button type="button" className="secondary" disabled={!url.startsWith('https://')} onClick={() => onPick({ url })}>
          Review
        </button>
      </span>
      <textarea id="palette-json" rows={5} value={text} onChange={(e) => setText(e.target.value)} placeholder='Or paste JSON: {"schemaVersion": 2, "id": "…", …}' spellCheck={false} />
      <div>
        <button type="button" className="secondary" disabled={!text.trim()} onClick={() => onPick({ palette: text, source: 'clipboard' })}>
          Review pasted JSON
        </button>
      </div>
      {fileError && <p className="error">{fileError}</p>}
    </div>
  );
}

function ReviewInstall({ project: p, choice, onBack, onDone }: { project: ProjectView; choice: PaletteChoice; onBack: () => void; onDone: () => void }) {
  const qc = useQueryClient();
  const preview = useQuery({ queryKey: ['palette-preview', p.id, choice], queryFn: () => api.previewPalette(p.id, choice), retry: false });
  const install = useMutation({
    mutationFn: () => api.installPalette(p.id, choice),
    onSuccess: onDone,
    onSettled: () => qc.invalidateQueries(),
  });
  return (
    <>
      <button type="button" className="ghost small" onClick={onBack}>
        ← Back
      </button>
      {preview.isLoading && <p className="muted">Checking the palette…</p>}
      {preview.data && <PaletteReview preview={preview.data} />}
      {preview.data && (
        <button type="button" className="primary" disabled={install.isPending || p.configDrift !== 'none'} onClick={() => install.mutate()}>
          {preview.data.installedVersion ? `Update to ${preview.data.palette.version}` : `Install ${preview.data.palette.name}`}
        </button>
      )}
      {p.configDrift !== 'none' && <p className="muted small">Review the change to project.json first.</p>}
      <ErrorText error={preview.error ?? install.error} />
    </>
  );
}

/** What installing adds or changes: every command with how it runs, warnings first. */
export function PaletteReview({ preview: pv }: { preview: PalettePreview }) {
  const p = pv.palette;
  const update = pv.installedVersion !== null;
  const shown = update ? p.commands.filter((c) => pv.diff.added.includes(c.id) || pv.diff.changed.some((x) => x.id === c.id)) : p.commands;
  return (
    <div className="preview">
      <h4>
        {p.name} <code className="muted">{p.id}@{p.version}</code>
      </h4>
      <p className="small">{p.description}</p>
      {update && (
        <p className="muted small">
          Update from {pv.installedVersion}: {pv.diff.added.length} new, {pv.diff.changed.length} changed, {pv.diff.removed.length} removed
          {pv.diff.removed.length > 0 && ` (${pv.diff.removed.join(', ')})`}.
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
        {shown.map((c) => {
          const change = pv.diff.changed.find((x) => x.id === c.id);
          return (
            <li key={c.id}>
              <span className="row wrap-row">
                <strong>{c.id}</strong>
                <Chip tone={c.approval === 'auto' ? 'ok' : c.approval === 'ask' ? 'warn' : 'bad'}>{c.approval === 'auto' ? 'runs without asking' : c.approval === 'ask' ? 'asks first' : 'never runs'}</Chip>
                {c.kind === 'background' && <Chip tone="muted">keeps running</Chip>}
                {update && pv.diff.added.includes(c.id) && <Chip tone="muted">new</Chip>}
                {change && <Chip tone={change.needsReapproval ? 'warn' : 'muted'}>changed: {change.fields.join(', ')}</Chip>}
              </span>
              <span className="muted small">{c.description}</span>
              <Argv argv={c.exec} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
