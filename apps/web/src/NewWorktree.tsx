import { type BaseBranch, type BranchSuggestion, branchNameProblem, type ProjectView, type WorkspaceMode } from '@hostbridge/core';
import { type UseMutationResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api, type SandboxChoice } from './api';
import { MODES, ModeIcon } from './modes';
import { ErrorText, Highlight } from './ui';
import { branchMatches } from './worktree-list';

export interface NewWorktreeInput {
  branch: string;
  mode: WorkspaceMode;
  sandbox?: SandboxChoice;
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

/** The *New worktree* button; the form is a dialog that opens on it. */
export function NewWorktree({
  project: p,
  create,
  onShow,
}: {
  project: ProjectView;
  create: UseMutationResult<unknown, Error, NewWorktreeInput>;
  onShow: (worktreeId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    button.current?.focus();
  };
  return (
    <>
      <button ref={button} type="button" className="primary" aria-haspopup="dialog" onClick={() => { create.reset(); setOpen(true); }}>
        + New worktree
      </button>
      {open && <NewWorktreeDialog project={p} create={create} onShow={onShow} onClose={close} />}
    </>
  );
}

/**
 * Branch, mode and sandbox in one place. A branch that exists is checked out as
 * it is; a name that matches none becomes a new branch (the daemon starts it
 * from develop when the repo has one). Mounted themselves get a sandbox each;
 * an isolated one can join a ready sandbox of the project instead.
 */
function NewWorktreeDialog({
  project: p,
  create,
  onShow,
  onClose,
}: {
  project: ProjectView;
  create: UseMutationResult<unknown, Error, NewWorktreeInput>;
  onShow: (worktreeId: string) => void;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [branch, setBranch] = useState('');
  const [listOpen, setListOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [mode, setMode] = useState<WorkspaceMode>(p.defaultMode);
  const [sandboxId, setSandboxId] = useState('new');
  const [keep, setKeep] = useState(false);
  useEffect(() => input.current?.focus(), []);

  const overview = useQuery({ queryKey: ['branches', p.id], queryFn: () => api.branches(p.id), staleTime: 30_000 });
  const sandboxes = useQuery({ queryKey: ['sandboxes', p.id], queryFn: () => api.sandboxes(p.id), refetchInterval: 5_000 });
  const makeDefault = useMutation({ mutationFn: (m: WorkspaceMode) => api.setDefaultMode(p.id, m), onSettled: () => qc.invalidateQueries() });

  // Only a ready isolated sandbox can be joined; shared mounted sandboxes come later.
  const joinable = mode === 'isolated' ? (sandboxes.data ?? []).filter((s) => s.state === 'ready' && s.mode === 'isolated') : [];
  const joined = joinable.find((s) => s.id === sandboxId);
  const sandboxChoice: SandboxChoice | undefined = joined ? { kind: 'existing', id: joined.id } : mode === 'isolated' && keep ? { kind: 'new', keep: true } : undefined;

  const branches = overview.data?.branches ?? [];
  const name = branch.trim();
  const taken = new Set(p.worktrees.flatMap((w) => (w.branch ? [w.branch] : [])));
  const matches = branchMatches(branches, branch, 50, { mode, taken });
  const showList = listOpen && matches.length > 0;
  const existing = name ? p.worktrees.find((w) => w.branch === name) : undefined;
  const known = name ? branches.find((b) => b.name === name) : undefined;
  const problem = name ? branchNameProblem(name) : null;
  const blocked = mode === 'mounted' && !!known?.checkedOut;
  const base = overview.data?.newBranchBase;
  const listId = `branch-options-${p.id}`;

  const choose = (b: BranchSuggestion) => {
    setBranch(b.name);
    setListOpen(false);
    setActive(-1);
  };
  const canSubmit = !!name && !existing && !problem && !blocked && !create.isPending;
  const submit = () => {
    if (!canSubmit) return;
    create.mutate({ branch: name, mode, ...(sandboxChoice ? { sandbox: sandboxChoice } : {}) }, { onSuccess: onClose });
  };

  const summary = !name ? null : existing ? (
    `${name} already has a worktree.`
  ) : problem ? (
    <span className="error">{problem}</span>
  ) : blocked ? (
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
  );

  return (
    <div
      className="overlay"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (showList) setListOpen(false);
          else onClose();
        }
      }}
    >
      <form
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-worktree-title"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="section-head">
          <h2 id="new-worktree-title">New worktree</h2>
          <button type="button" className="ghost small" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="field">
          <label htmlFor="new-branch">Branch</label>
          <input
            ref={input}
            id="new-branch"
            role="combobox"
            aria-label="Branch: pick one or type a new name"
            aria-autocomplete="list"
            aria-expanded={showList}
            aria-controls={listId}
            aria-activedescendant={showList && active >= 0 ? `${listId}-${active}` : undefined}
            placeholder="Pick a branch, or type a new name"
            value={branch}
            onFocus={() => setListOpen(true)}
            onChange={(e) => {
              setBranch(e.target.value);
              setListOpen(true);
              setActive(-1);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setListOpen(true);
                setActive((i) => Math.min(i + 1, matches.length - 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActive((i) => Math.max(i - 1, -1));
              } else if (e.key === 'Enter' && showList && active >= 0) {
                e.preventDefault();
                const b = matches[active];
                if (b) choose(b);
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
          <p className="muted small field-note" aria-live="polite">{summary}</p>
        </div>

        <fieldset className="field">
          <legend>Mode</legend>
          <div className="segmented" role="radiogroup" aria-label="Mode for the new worktree">
            {(['mounted', 'isolated'] as const).map((m) => (
              <label key={m} className={`seg mode-${m}`} title={MODES[m].title}>
                <input type="radio" name={`new-mode-${p.id}`} value={m} checked={mode === m} onChange={() => setMode(m)} />
                <ModeIcon mode={m} />
                {MODES[m].label}
              </label>
            ))}
          </div>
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
        </fieldset>

        <div className="field">
          <label htmlFor="new-sandbox">Sandbox</label>
          {mode === 'isolated' ? (
            <>
              <select id="new-sandbox" value={joined ? joined.id : 'new'} onChange={(e) => setSandboxId(e.target.value)}>
                <option value="new">New sandbox</option>
                {joinable.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.ref.name} · {s.worktrees.length} worktree{s.worktrees.length === 1 ? '' : 's'}
                  </option>
                ))}
              </select>
              {joined ? (
                <p className="muted small field-note">Joining skips creating and setting up a machine; the worktree gets its own folder and branch in it.</p>
              ) : (
                <label className="check small" title="Stays when its last worktree is deleted, e.g. to prepare it by hand and reuse it">
                  <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} /> Keep the sandbox when its last worktree is deleted
                </label>
              )}
            </>
          ) : (
            <p className="muted small field-note">A mounted worktree gets a sandbox of its own, created with it and deleted with it.</p>
          )}
        </div>

        <ErrorText error={create.error} />
        <div className="modal-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          {existing ? (
            <button
              type="button"
              className="secondary"
              onClick={() => {
                onShow(existing.id);
                onClose();
              }}
            >
              Show its worktree
            </button>
          ) : (
            <button type="submit" className="primary" disabled={!canSubmit}>
              {create.isPending ? 'Creating…' : joined ? 'Create in sandbox' : mode === 'isolated' ? 'Create with new sandbox' : 'Create worktree + sandbox'}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}
