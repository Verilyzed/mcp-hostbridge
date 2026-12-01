import {
  type BaseBranch,
  type BranchSuggestion,
  branchNameProblem,
  type ProjectView,
  type ProvisionStep,
  provisionSteps,
  type WorkspaceMode,
  type WorktreeView,
} from '@hostbridge/core';
import { type UseMutationResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, type ChannelStatus } from './api';
import { useStored } from './storage';
import { Chip, ConfirmButton, CopyText, ErrorText, Highlight, time, useCopy } from './ui';
import {
  branchMatches,
  EMPTY_FILTER,
  filterWorktrees,
  foldedByDefault,
  isFiltering,
  isFolded,
  type ListFilter,
  type SandboxFilter,
  type SortMode,
  type StateFilter,
  type StoredFold,
  sortWorktrees,
  syncSummary,
  type WorktreeFacts,
} from './worktree-list';

const stateTone = { ready: 'ok', creating: 'warn', deleting: 'warn', failed: 'bad' } as const;
const stateLabel: Record<StateFilter, string> = { ready: 'Ready', failed: 'Failed', busy: 'Creating / deleting' };
const sandboxLabel: Record<SandboxFilter, string> = { running: 'Running', stopped: 'Stopped' };
const NO_FACTS: WorktreeFacts = { running: false, pending: 0, attentionSince: null, lastUsed: null };

export const vscodeLink = (path: string) => `vscode://file${encodeURI(path)}?windowId=_blank`;
export const claudeCommand = (w: WorktreeView) =>
  w.sandbox ? `orb -m ${w.sandbox.ref.name} -w ${w.sandbox.guestPath} hostbridge-claude` : null;

const nowIso = () => new Date().toISOString();

const MODES: Record<WorkspaceMode, { label: string; title: string; hint: string }> = {
  mounted: {
    label: 'Mounted',
    title: 'Mounted: a folder on this Mac is shared with the sandbox at /workspace. Host commands are available.',
    hint: 'A git worktree folder on this Mac, shared with the sandbox. Host commands available.',
  },
  isolated: {
    label: 'Isolated',
    title: 'Isolated: the sandbox keeps its own clone; nothing on this Mac is shared. Fetch and push go through HostBridge.',
    hint: 'The sandbox keeps its own clone; nothing on this Mac is shared. No host commands; fetch and push go through HostBridge.',
  },
};

/** Folder (mounted: shared with this Mac) or padlock (isolated: nothing shared). */
function ModeIcon({ mode }: { mode: WorkspaceMode }) {
  return (
    <svg className="mode-icon" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      {mode === 'mounted' ? (
        <path d="M1.75 3.5h4l1.5 1.5h7v7.5H1.75z" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
      ) : (
        <>
          <rect x="3" y="7" width="10" height="7" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
          <path d="M5.25 7V5a2.75 2.75 0 0 1 5.5 0v2" fill="none" stroke="currentColor" strokeWidth="1.5" />
        </>
      )}
    </svg>
  );
}

export function ModeBadge({ mode }: { mode: WorkspaceMode }) {
  return (
    <span className={`mode-badge mode-${mode}`} title={MODES[mode].title}>
      <ModeIcon mode={mode} />
      {MODES[mode].label}
    </span>
  );
}

/** The worktree list: search, filters, sort, folding, and creating new ones. */
export function WorktreesSection({ project: p, focusId }: { project: ProjectView; focusId: string | null }) {
  const qc = useQueryClient();
  const channels = useQuery({ queryKey: ['channels'], queryFn: api.channels, refetchInterval: 5_000 });
  const approvals = useQuery({ queryKey: ['approvals'], queryFn: api.approvals, refetchInterval: 15_000 });
  const requests = useQuery({ queryKey: ['requests'], queryFn: api.requests, refetchInterval: 15_000 });
  const [filter, setFilter] = useStored<ListFilter>(`filter:${p.id}`, EMPTY_FILTER);
  const [sort, setSort] = useStored<SortMode>('worktree-sort', 'recent');
  const [folds, setFolds] = useStored<Record<string, StoredFold>>(`folds:${p.id}`, {});
  const [lastUsed, setLastUsed] = useStored<Record<string, string>>('last-used', {});
  const [focus, setFocus] = useState<string | null>(focusId);
  useEffect(() => setFocus(focusId), [focusId]);
  const search = useRef<HTMLInputElement>(null);

  const create = useMutation({
    mutationFn: ({ branch, mode }: NewWorktreeInput) => api.createWorktree(p.id, branch, { mode }),
    onSuccess: (wt) => {
      setFocus(wt.id);
      setFilter((f) => ({ ...f, query: '' }));
    },
    onSettled: () => qc.invalidateQueries(),
  });

  // `/` jumps to the search box (unless the user is typing somewhere).
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      e.preventDefault();
      search.current?.focus();
    };
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, []);

  const channelOf = (id: string): ChannelStatus | undefined => channels.data?.find((c) => c.worktreeId === id);
  const facts = new Map<string, WorktreeFacts>();
  for (const w of p.worktrees) {
    const waiting = [
      ...(approvals.data ?? []).filter((a) => a.worktreeId === w.id).map((a) => a.createdAt),
      ...(requests.data ?? []).filter((r) => r.worktreeId === w.id).map((r) => r.createdAt),
    ].sort();
    facts.set(w.id, {
      running: channelOf(w.id)?.state === 'connected',
      pending: waiting.length,
      attentionSince: w.state === 'failed' || w.state === 'creating' ? w.updatedAt : (waiting[0] ?? null),
      lastUsed: lastUsed[w.id] ?? null,
    });
  }
  const factsOf = (w: WorktreeView) => facts.get(w.id) ?? NO_FACTS;

  const defaultFolded = foldedByDefault(p.worktrees);
  const shown = sortWorktrees(filterWorktrees(p.worktrees, filter, factsOf), sort, factsOf);
  const filtering = isFiltering(filter);
  const hasIsolated = p.worktrees.some((w) => w.mode === 'isolated');
  const setFold = (id: string, folded: boolean) => setFolds((f) => ({ ...f, [id]: { folded, at: nowIso() } }));
  const foldAll = (folded: boolean) =>
    setFolds((f) => {
      const next: Record<string, StoredFold> = {};
      // Keep only worktrees that still exist.
      for (const w of p.worktrees) if (f[w.id]) next[w.id] = f[w.id] as StoredFold;
      for (const w of shown) next[w.id] = { folded, at: nowIso() };
      return next;
    });
  const used = (id: string) => setLastUsed((m) => ({ ...m, [id]: nowIso() }));
  const toggle = <K extends 'states' | 'sandbox' | 'modes'>(key: K, value: NonNullable<ListFilter[K]>[number]) =>
    setFilter((f) => {
      const list = (f[key] ?? []) as string[];
      return { ...f, [key]: list.includes(value) ? list.filter((x) => x !== value) : [...list, value] };
    });
  const query = filter.query.trim();
  const canCreateFromQuery = query !== '' && !branchNameProblem(query) && !p.worktrees.some((w) => w.branch === query);

  return (
    <section className="stack" id="section-worktrees" aria-label="Worktrees">
      <div className="section-head">
        <h2>
          Worktrees <span className="muted small">{p.worktrees.length}</span>
        </h2>
        <NewWorktree
          project={p}
          create={create}
          onShow={(id) => {
            setFilter(EMPTY_FILTER);
            setFocus(id);
          }}
        />
      </div>
      <ErrorText error={create.error} />

      {p.worktrees.length > 1 && (
        <div className="list-tools">
          <input
            ref={search}
            id={`worktree-search-${p.id}`}
            type="search"
            className="search"
            aria-label="Search worktrees by branch or folder"
            aria-keyshortcuts="/"
            placeholder="Search worktrees  ( / )"
            value={filter.query}
            onChange={(e) => setFilter((f) => ({ ...f, query: e.target.value }))}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setFilter((f) => ({ ...f, query: '' }));
                e.currentTarget.blur();
              }
            }}
            spellCheck={false}
          />
          <div className="filter-chips" role="group" aria-label="Filter worktrees">
            {(['ready', 'failed', 'busy'] as const).map((s) => (
              <button key={s} type="button" className="filter-chip" aria-pressed={filter.states.includes(s)} onClick={() => toggle('states', s)}>
                {stateLabel[s]}
              </button>
            ))}
            <span className="divider" aria-hidden="true" />
            {(['running', 'stopped'] as const).map((s) => (
              <button key={s} type="button" className="filter-chip" aria-pressed={filter.sandbox.includes(s)} onClick={() => toggle('sandbox', s)}>
                {sandboxLabel[s]}
              </button>
            ))}
            {(hasIsolated || (filter.modes?.length ?? 0) > 0) && (
              <>
                <span className="divider" aria-hidden="true" />
                {(['mounted', 'isolated'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    className={`filter-chip mode-chip mode-${m}`}
                    aria-pressed={filter.modes?.includes(m) ?? false}
                    title={MODES[m].title}
                    onClick={() => toggle('modes', m)}
                  >
                    <ModeIcon mode={m} />
                    {MODES[m].label}
                  </button>
                ))}
              </>
            )}
          </div>
          <span className="row">
            <select id={`worktree-sort-${p.id}`} aria-label="Sort worktrees" value={sort} onChange={(e) => setSort(e.target.value as SortMode)}>
              <option value="recent">Recently used</option>
              <option value="name">Branch name</option>
              <option value="state">State</option>
            </select>
            <button type="button" className="ghost small" onClick={() => foldAll(true)}>
              Fold all
            </button>
            <button type="button" className="ghost small" onClick={() => foldAll(false)}>
              Unfold all
            </button>
          </span>
        </div>
      )}

      {filtering && (
        <p className="muted small">
          {shown.length} of {p.worktrees.length} shown ·{' '}
          <button type="button" className="link" onClick={() => setFilter(EMPTY_FILTER)}>
            Clear filters
          </button>
        </p>
      )}
      {filtering && shown.length === 0 && (
        <div className="empty row wrap-row">
          <span>No worktree matches.</span>
          {canCreateFromQuery && (
            <button type="button" className="primary" disabled={create.isPending} onClick={() => create.mutate({ branch: query, mode: p.defaultMode })}>
              Create {p.defaultMode === 'isolated' ? 'isolated ' : ''}worktree for “{query}”
            </button>
          )}
        </div>
      )}

      <ul className="worktree-list">
        {shown.map((w) => {
          const f = factsOf(w);
          const folded = isFolded(w, { defaultFolded, stored: folds[w.id], facts: f, focusId: focus });
          return (
            <li key={w.id}>
              <WorktreeCard
                worktree={w}
                folded={folded}
                onFold={(next) => {
                  setFold(w.id, next);
                  if (!next) used(w.id);
                  if (next && focus === w.id) setFocus(null);
                }}
                facts={f}
                channel={channelOf(w.id)}
                query={filter.query}
                focused={focus === w.id}
                onUse={() => used(w.id)}
              />
            </li>
          );
        })}
      </ul>
    </section>
  );
}

interface NewWorktreeInput {
  branch: string;
  mode: WorkspaceMode;
}

const baseLabel = (b: BaseBranch) => (b.remote ? `${b.remote}/${b.branch}` : b.branch);
/** Where a branch lives, as two fixed columns so the tags line up on every row. */
function BranchWhere({ branch: b }: { branch: BranchSuggestion }) {
  const [first, ...more] = b.remotes;
  return (
    <>
      <span className="where-col">{b.local && <span className="tag tag-local">local</span>}</span>
      <span className="where-col">
        {first && (
          <span className="tag tag-remote" title={b.remotes.join(', ')}>
            {first}
            {more.length > 0 && ` +${more.length}`}
          </span>
        )}
      </span>
    </>
  );
}

/**
 * One field for the branch name, with matching branches listed under it.
 * Picking one uses that branch; a name that matches none becomes a new branch
 * (the daemon starts it from develop when the repo has one).
 */
function NewWorktree({
  project: p,
  create,
  onShow,
}: {
  project: ProjectView;
  create: UseMutationResult<unknown, Error, NewWorktreeInput>;
  onShow: (worktreeId: string) => void;
}) {
  const [branch, setBranch] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [wanted, setWanted] = useState(false);
  const [mode, setMode] = useState<WorkspaceMode>(p.defaultMode);
  useEffect(() => setMode(p.defaultMode), [p.defaultMode]);
  const qc = useQueryClient();
  const makeDefault = useMutation({ mutationFn: (m: WorkspaceMode) => api.setDefaultMode(p.id, m), onSettled: () => qc.invalidateQueries() });
  const overview = useQuery({ queryKey: ['branches', p.id], queryFn: () => api.branches(p.id), enabled: wanted, staleTime: 30_000 });
  const branches = overview.data?.branches ?? [];
  const name = branch.trim();
  const taken = new Set(p.worktrees.flatMap((w) => (w.branch ? [w.branch] : [])));
  const matches = branchMatches(branches, branch, 50, { mode, taken });
  const showList = open && matches.length > 0;
  const existing = name ? p.worktrees.find((w) => w.branch === name) : undefined;
  const known = name ? branches.find((b) => b.name === name) : undefined;
  const problem = name ? branchNameProblem(name) : null;
  const listId = `branch-options-${p.id}`;
  const base = overview.data?.newBranchBase;

  const choose = (b: BranchSuggestion) => {
    setBranch(b.name);
    setOpen(false);
    setActive(-1);
  };
  const submit = () => {
    if (!name || existing || problem) return;
    create.mutate({ branch: name, mode }, { onSuccess: () => setBranch('') });
  };

  const modeName = `new-mode-${p.id}`;
  return (
    <div className="new-worktree">
      <form
        className="row wrap-row"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <fieldset className="segmented" aria-label="Mode for the new worktree">
          {(['mounted', 'isolated'] as const).map((m) => (
            <label key={m} className={`seg mode-${m}`} title={MODES[m].title}>
              <input type="radio" name={modeName} value={m} checked={mode === m} onChange={() => setMode(m)} />
              <ModeIcon mode={m} />
              {MODES[m].label}
            </label>
          ))}
        </fieldset>
        <div className="combo">
          <input
            id="new-branch"
            role="combobox"
            aria-label="Branch for a new worktree: pick one or type a new name"
            aria-autocomplete="list"
            aria-expanded={showList}
            aria-controls={listId}
            aria-activedescendant={showList && active >= 0 ? `${listId}-${active}` : undefined}
            placeholder="Branch, or a new name"
            value={branch}
            onFocus={() => {
              setWanted(true);
              setOpen(true);
            }}
            onBlur={() => setOpen(false)}
            onChange={(e) => {
              setBranch(e.target.value);
              setOpen(true);
              setActive(-1);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setOpen(true);
                setActive((i) => Math.min(i + 1, matches.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((i) => Math.max(i - 1, -1));
              } else if (e.key === 'Enter' && showList && active >= 0) {
                e.preventDefault();
                const b = matches[active];
                if (b) choose(b);
              } else if (e.key === 'Escape') {
                if (showList) setOpen(false);
                else setBranch('');
              }
            }}
            spellCheck={false}
            autoComplete="off"
          />
          {showList && (
            <ul id={listId} role="listbox" className="combo-list" aria-label="Branches">
              {matches.map((b, i) => (
                <li
                  key={b.name}
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  className={i === active ? 'active' : undefined}
                  // mousedown, not click: picking must not blur the field first
                  onMouseDown={(e) => {
                    e.preventDefault();
                    choose(b);
                  }}
                  onMouseEnter={() => setActive(i)}
                >
                  <code className="branch-name" title={b.name}>
                    <Highlight text={b.name} query={branch} />
                  </code>
                  <BranchWhere branch={b} />
                </li>
              ))}
              <li className="combo-help" role="presentation" aria-hidden="true">
                <kbd>↑</kbd> <kbd>↓</kbd> choose · <kbd>Enter</kbd> use · <kbd>Esc</kbd> close
              </li>
            </ul>
          )}
        </div>
        {existing ? (
          <button
            type="button"
            className="secondary"
            onClick={() => {
              onShow(existing.id);
              setBranch('');
            }}
          >
            Show its worktree
          </button>
        ) : (
          <button type="submit" className="primary" disabled={!name || !!problem || create.isPending || (mode === 'mounted' && !!known?.checkedOut)}>
            {create.isPending ? 'Creating…' : mode === 'isolated' ? 'New isolated sandbox' : 'New worktree + sandbox'}
          </button>
        )}
      </form>
      <p className="muted small" aria-live="polite">
        {!name ? null : existing ? (
          `${name} already has a worktree.`
        ) : problem ? (
          <span className="error">{problem}</span>
        ) : mode === 'mounted' && known?.checkedOut ? (
          <>
            {name} is checked out in another folder (often the main folder); git allows a branch there only once.{' '}
            <button type="button" className="link" onClick={() => setMode('isolated')}>
              Use an isolated sandbox
            </button>{' '}
            (its clone is not a folder on this Mac).
          </>
        ) : known?.local ? (
          mode === 'isolated' ? `Copies the branch ${name} into the sandbox.` : `Uses the existing branch ${name}.`
        ) : known ? (
          `Uses ${known.remotes[0]}/${name} and tracks it.`
        ) : overview.data ? (
          `New branch ${name}, based on ${base ? baseLabel(base) : (overview.data.defaultBranch ?? 'the default branch')}.`
        ) : (
          `New branch ${name}.`
        )}
      </p>
      <p className={`muted small mode-hint mode-${mode}`}>
        <ModeIcon mode={mode} /> {MODES[mode].hint}
        {mode !== p.defaultMode && (
          <>
            {' '}
            <button type="button" className="link" disabled={makeDefault.isPending} onClick={() => makeDefault.mutate(mode)}>
              Make {MODES[mode].label.toLowerCase()} the default
            </button>
          </>
        )}
      </p>
    </div>
  );
}

function WorktreeCard({
  worktree: w,
  folded,
  onFold,
  facts,
  channel,
  query,
  focused,
  onUse,
}: {
  worktree: WorktreeView;
  folded: boolean;
  onFold: (folded: boolean) => void;
  facts: WorktreeFacts;
  channel: ChannelStatus | undefined;
  query: string;
  focused: boolean;
  onUse: () => void;
}) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries();
  const start = useMutation({ mutationFn: () => api.startSandbox(w.id), onSettled: refresh });
  const stop = useMutation({ mutationFn: () => api.stopSandbox(w.id), onSettled: refresh });
  const ref = useRef<HTMLElement>(null);
  const [copied, copy] = useCopy();
  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, [focused]);
  const claude = claudeCommand(w);
  const ready = w.state === 'ready';
  const bodyId = `worktree-body-${w.id}`;
  const sync = w.mode === 'isolated' ? syncSummary(w.sandbox?.git) : { parts: [], short: null, work: false };
  const sandboxState = facts.running ? 'running' : channel?.state === 'retrying' ? 'link retrying' : channel?.state === 'connecting' ? 'connecting' : 'stopped';

  return (
    <article
      ref={ref}
      className={`worktree panel mode-${w.mode}${folded ? ' folded' : ''}${focused ? ' focused' : ''}${w.state === 'failed' ? ' attention' : ''}`}
    >
      <div className="worktree-row">
        <button type="button" className="fold-toggle" aria-expanded={!folded} aria-controls={bodyId} onClick={() => onFold(!folded)}>
          <span className="caret" aria-hidden="true">
            {folded ? '▸' : '▾'}
          </span>
          <span className="worktree-name">
            {w.isDefault ? <Highlight text="Main folder" query={query} /> : <code><Highlight text={w.branch ?? ''} query={query} /></code>}
          </span>
        </button>
        <span className="row wrap-row worktree-chips">
          <ModeBadge mode={w.mode} />
          <Chip tone={stateTone[w.state]}>{w.state}</Chip>
          {ready && (
            <Chip tone={facts.running ? 'ok' : channel?.state === 'retrying' ? 'bad' : 'muted'} title={channel?.lastError ?? undefined}>
              {sandboxState}
            </Chip>
          )}
          {facts.pending > 0 && (
            <Chip tone="warn" title="Approvals or command requests from this worktree">
              {facts.pending} waiting
            </Chip>
          )}
          {sync.short && (
            <span className="sync-chip" title={`Git in the sandbox: ${sync.parts.join(', ')}`}>
              {sync.short}
            </span>
          )}
        </span>
        <span className="row quick">
          {w.hostPath && (
            <a className="button secondary small" href={vscodeLink(w.hostPath)} onClick={onUse}>
              VS Code
            </a>
          )}
          {ready && claude && (
            <button
              type="button"
              className="secondary small"
              title={`Copy: ${claude}`}
              onClick={() => {
                copy(claude);
                onUse();
              }}
            >
              {copied === claude ? 'Copied' : 'Claude'}
            </button>
          )}
          {ready &&
            (facts.running ? (
              <ConfirmButton label="Stop" confirm="Stop the sandbox? Claude sessions in it end." tone="secondary" small disabled={stop.isPending} onConfirm={() => stop.mutate()} />
            ) : (
              <button type="button" className="ghost small" disabled={start.isPending} onClick={() => start.mutate()}>
                {start.isPending ? 'Starting…' : 'Start'}
              </button>
            ))}
          <details className="menu">
            <summary className="button ghost small" aria-label={`More actions for ${w.branch ?? 'main folder'}`}>
              ⋯
            </summary>
            <div className="menu-items">
              {w.branch && (
                <button type="button" className="ghost small" onClick={() => copy(w.branch ?? '')}>
                  {copied === w.branch ? 'Copied' : 'Copy branch name'}
                </button>
              )}
              {w.hostPath ? (
                <button type="button" className="ghost small" onClick={() => copy(w.hostPath ?? '')}>
                  {copied === w.hostPath ? 'Copied' : 'Copy folder path'}
                </button>
              ) : (
                w.sandbox && (
                  <button type="button" className="ghost small" onClick={() => copy(w.sandbox?.ref.name ?? '')}>
                    {copied === w.sandbox.ref.name ? 'Copied' : 'Copy sandbox name'}
                  </button>
                )
              )}
            </div>
          </details>
        </span>
      </div>
      <ErrorText error={start.error ?? stop.error} />
      {!folded && (
        <div id={bodyId} className="worktree-body">
          <WorktreeBody worktree={w} channel={channel} running={facts.running} />
        </div>
      )}
    </article>
  );
}

const STEP_LABEL: Record<ProvisionStep, string> = {
  'git.worktree': 'git worktree add',
  'sandbox.create': 'Create sandbox',
  'sandbox.start': 'Start',
  'sandbox.verify': 'Prove isolation',
  'sandbox.bootstrap': 'Install Claude Code',
  'workspace.seed': 'Copy the repository in',
};

function WorktreeBody({ worktree: w, channel, running }: { worktree: WorktreeView; channel: ChannelStatus | undefined; running: boolean }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries();
  const retry = useMutation({ mutationFn: () => api.retry(w.id), onSettled: refresh });
  const verify = useMutation({ mutationFn: () => api.verify(w.id), onSettled: refresh });
  const report = w.sandbox?.isolation;
  const steps = provisionSteps(w);
  const claude = claudeCommand(w);
  return (
    <>
      {(w.state === 'creating' || w.state === 'failed') && (
        <ol className="steps">
          {steps.map((s) => {
            const done = w.completedSteps.includes(s);
            const current = !done && steps.find((x) => !w.completedSteps.includes(x)) === s;
            return (
              <li key={s} className={done ? 'done' : current ? (w.state === 'failed' ? 'failed' : 'current') : ''}>
                {STEP_LABEL[s]}
              </li>
            );
          })}
        </ol>
      )}
      {w.lastError && <p className="error">{w.lastError}</p>}
      {channel?.state === 'retrying' && channel.lastError && <p className="muted small">Agent link: {channel.lastError}</p>}

      <dl className="facts">
        {w.hostPath ? (
          <>
            <dt>Folder</dt>
            <dd>
              <code className="path">{w.hostPath}</code>
            </dd>
          </>
        ) : (
          <>
            <dt>Code</dt>
            <dd>The sandbox's own clone; no folder on this Mac</dd>
            <dt>Host commands</dt>
            <dd>Off: an isolated sandbox runs its own code</dd>
          </>
        )}
        {w.sandbox && (
          <>
            <dt>Machine</dt>
            <dd>
              <code>{w.sandbox.ref.name}</code>
            </dd>
            <dt>{w.mode === 'isolated' ? 'Clone in sandbox' : 'Folder in sandbox'}</dt>
            <dd>
              <code>{w.sandbox.guestPath}</code>
            </dd>
          </>
        )}
        {w.state === 'ready' && (
          <>
            <dt>Agent link</dt>
            <dd>
              {channel?.state ?? 'down'}
              {channel?.state === 'connected' && channel.sessions > 0 ? ` · ${channel.sessions} session${channel.sessions === 1 ? '' : 's'}` : ''}
            </dd>
          </>
        )}
        {w.state === 'ready' && claude && (
          <>
            <dt>Open Claude</dt>
            <dd>
              <CopyText text={claude} />
            </dd>
          </>
        )}
      </dl>

      {w.mode === 'isolated' && w.state === 'ready' && <SyncPanel worktree={w} running={running} />}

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

      {(w.state === 'ready' || w.state === 'failed') && (
        <div className="row">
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
      )}
      <ErrorText error={retry.error ?? verify.error} />
      {!w.isDefault && <DeleteWorktree worktree={w} />}
    </>
  );
}

/** Isolated worktrees: the clone's state, and fetch / push through this Mac. */
function SyncPanel({ worktree: w, running }: { worktree: WorktreeView; running: boolean }) {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries();
  const check = useMutation({ mutationFn: () => api.refreshGit(w.id), onSettled: refresh });
  const fetchIn = useMutation({ mutationFn: () => api.fetchGit(w.id), onSettled: refresh });
  const push = useMutation({ mutationFn: () => api.pushGit(w.id), onSettled: refresh });
  const git = w.sandbox?.git;
  const sync = syncSummary(git);
  const busy = check.isPending || fetchIn.isPending || push.isPending;
  // Opening the card shows fresh numbers (at most once a minute).
  const stale = !git || Date.now() - Date.parse(git.checkedAt) > 60_000;
  const { mutate: recheck } = check;
  useEffect(() => {
    if (running && stale) recheck();
  }, [running, stale, recheck]);
  const toPush = git ? (git.upstream ? git.ahead : git.unpushed) : 0;
  return (
    <section className="sync" aria-label="Git in the sandbox">
      <div className="row wrap-row sync-head">
        <strong>Git</strong>
        <span>{git ? sync.parts.join(' · ') : running ? 'Checking…' : 'Start the sandbox to see its git state'}</span>
        {git && <span className="muted small">checked {time(git.checkedAt)}</span>}
      </div>
      {git?.otherBranch && (
        <p className="muted small">
          The sandbox has <code>{git.otherBranch}</code> checked out, not <code>{w.branch}</code>. Push sends <code>{w.branch}</code>.
        </p>
      )}
      <div className="row wrap-row">
        <button type="button" className="secondary" disabled={!running || busy} onClick={() => fetchIn.mutate()}>
          {fetchIn.isPending ? 'Fetching…' : 'Fetch'}
        </button>
        <button type="button" className={toPush ? 'primary' : 'secondary'} disabled={!running || busy || !git?.head} onClick={() => push.mutate()}>
          {push.isPending ? 'Pushing…' : `Push ${w.branch}`}
        </button>
        <button type="button" className="ghost small" disabled={!running || busy} onClick={() => check.mutate()}>
          Refresh
        </button>
      </div>
      {fetchIn.data && (
        <p className="muted small" aria-live="polite">
          {fetchIn.data.updatedRefs ? `Sent ${fetchIn.data.updatedRefs} updated branch(es) from origin into the sandbox.` : 'The sandbox was already up to date.'}
          {fetchIn.data.warning && <span className="error"> {fetchIn.data.warning}</span>}
        </p>
      )}
      {push.data && (
        <p className="ok-text small" aria-live="polite">
          Pushed <code>{push.data.sha.slice(0, 10)}</code> to origin/{push.data.branch}.
        </p>
      )}
      <ErrorText error={check.error ?? fetchIn.error ?? push.error} />
      <p className="muted small">
        Fetch and push run on this Mac with your git credentials; the sandbox has none. Push sends only <code>{w.branch}</code>, never forced. The agent can do the same
        with its <code>git_fetch</code> and <code>git_push</code> tools; its pushes wait for your approval.
      </p>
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
  const isolated = w.mode === 'isolated';
  const start = useMutation({ mutationFn: () => api.startSandbox(w.id), onSettled: () => qc.invalidateQueries() });
  const push = useMutation({ mutationFn: () => api.pushGit(w.id), onSettled: () => qc.invalidateQueries() });
  if (!open) {
    return (
      <div>
        <button type="button" className="danger" disabled={w.state === 'creating' || w.state === 'deleting'} onClick={() => setOpen(true)}>
          Delete worktree…
        </button>
      </div>
    );
  }
  const i = preview.data?.inspection;
  const inspectionError = preview.data?.inspectionError ?? null;
  // In an isolated sandbox, unpushed commits are lost with it; on the host only when the branch goes too.
  const losesWork =
    !!inspectionError || (!!i && (i.uncommitted.length > 0 || i.untracked.length > 0 || ((isolated || opts.deleteBranch) && i.unpushed > 0)));
  const where = isolated ? ' in the sandbox' : '';
  return (
    <div className="preview">
      <h3>{isolated ? `Delete the isolated sandbox for ${w.branch}?` : `Delete ${w.branch}?`}</h3>
      {preview.isLoading && <p className="muted">{isolated ? 'Checking the sandbox…' : 'Checking the worktree…'}</p>}
      {preview.data && i && (
        <>
          {inspectionError ? (
            <p className="error">
              {isolated ? 'The sandbox could not be checked' : 'Git could not check this worktree'}, so it is unknown what deleting would lose: <code>{inspectionError}</code>
              {isolated && (
                <>
                  {' '}
                  <button
                    type="button"
                    className="secondary small"
                    disabled={start.isPending}
                    onClick={() => start.mutate(undefined, { onSuccess: () => void preview.refetch() })}
                  >
                    {start.isPending ? 'Starting…' : 'Start it and check'}
                  </button>
                </>
              )}
            </p>
          ) : (
            <ul className="checks">
              <li className={i.uncommitted.length ? 'bad' : 'ok'}>
                <span aria-hidden="true">{i.uncommitted.length ? '✗' : '✓'}</span>{' '}
                {i.uncommitted.length ? `${i.uncommitted.length} uncommitted change(s)${where}` : `No uncommitted changes${where}`}
                <FileList files={i.uncommitted} />
              </li>
              <li className={i.untracked.length ? 'bad' : 'ok'}>
                <span aria-hidden="true">{i.untracked.length ? '✗' : '✓'}</span>{' '}
                {i.untracked.length ? `${i.untracked.length} untracked file(s)${where}` : `No untracked files${where}`}
                <FileList files={i.untracked} />
              </li>
              <li className={i.unpushed ? 'bad' : 'ok'}>
                <span aria-hidden="true">{i.unpushed ? '✗' : '✓'}</span>{' '}
                {isolated
                  ? i.unpushed
                    ? `${i.unpushed} commit(s) not pushed: they exist only in the sandbox`
                    : 'Every commit is on the remote'
                  : i.unpushed
                    ? `${i.unpushed} commit(s) only on this branch`
                    : 'Every commit is on another branch or a remote'}
                {isolated && i.unpushed > 0 && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="secondary small"
                      disabled={push.isPending}
                      onClick={() => push.mutate(undefined, { onSuccess: () => void preview.refetch() })}
                    >
                      {push.isPending ? 'Pushing…' : 'Push first'}
                    </button>
                  </>
                )}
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
          {!isolated && (
            <label className="toggle" htmlFor={`del-branch-${w.id}`}>
              <input id={`del-branch-${w.id}`} type="checkbox" checked={opts.deleteBranch} onChange={(e) => setChoice({ ...opts, deleteBranch: e.target.checked })} />
              Delete the local branch {w.branch}
            </label>
          )}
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
          <p className="muted small">
            {isolated ? 'The sandbox and its clone are deleted.' : 'The sandbox is deleted.'} The audit log keeps this worktree's runs.
          </p>
          <div className="row">
            <button
              type="button"
              className="danger solid"
              disabled={del.isPending || preview.data.activeRuns > 0 || (losesWork && !opts.discardChanges)}
              onClick={() => del.mutate()}
            >
              {del.isPending ? 'Deleting…' : isolated ? 'Delete sandbox' : 'Delete worktree and sandbox'}
            </button>
            <button type="button" className="ghost" onClick={() => setOpen(false)}>
              Cancel
            </button>
          </div>
        </>
      )}
      <ErrorText error={preview.error ?? del.error ?? start.error ?? push.error} />
    </div>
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
