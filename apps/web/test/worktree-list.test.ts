import type { CommandRun, ProjectView, WorktreeView } from '@hostbridge/core';
import { describe, expect, it } from 'vitest';
import {
  branchMatches,
  EMPTY_FILTER,
  EMPTY_RUN_FILTER,
  deepLink,
  filterRuns,
  filterWorktrees,
  foldedByDefault,
  highlightParts,
  isFolded,
  jumpTargets,
  runOutcome,
  searchTargets,
  sortWorktrees,
  syncSummary,
  type WorktreeFacts,
} from '../src/worktree-list';

const wt = (id: string, branch: string | null, patch: Partial<WorktreeView> = {}): WorktreeView => ({
  id,
  projectId: 'p',
  branch,
  isDefault: branch === null,
  mode: 'mounted',
  hostPath: branch === null ? '/Users/dev/shop' : `/Users/dev/shop.worktrees/${branch.replace(/\//g, '-')}`,
  gitCommonDir: null,
  baseBranch: null,
  state: 'ready',
  completedSteps: [],
  lastError: null,
  updatedAt: '2026-11-01T00:00:00.000Z',
  sandbox: null,
  ...patch,
});

const none: WorktreeFacts = { running: false, pending: 0, attentionSince: null, lastUsed: null };
const facts = (map: Record<string, Partial<WorktreeFacts>> = {}) => (w: WorktreeView) => ({ ...none, ...map[w.id] });

const twenty = [wt('main', null), ...Array.from({ length: 20 }, (_, i) => wt(`w${i}`, `MEA-${100 + i}-ticket-${i}`))];

describe('worktree search and filters', () => {
  it('finds a worktree among 20 by part of the branch name, case-insensitive, all words', () => {
    const r = filterWorktrees(twenty, { ...EMPTY_FILTER, query: 'mea-107' }, facts());
    expect(r.map((w) => w.id)).toEqual(['w7']);
    expect(filterWorktrees(twenty, { ...EMPTY_FILTER, query: 'ticket 13' }, facts()).map((w) => w.id)).toEqual(['w13']);
    expect(filterWorktrees(twenty, { ...EMPTY_FILTER, query: 'nothing-like-this' }, facts())).toEqual([]);
  });

  it('matches the folder and the main folder label too', () => {
    expect(filterWorktrees(twenty, { ...EMPTY_FILTER, query: 'main folder' }, facts()).map((w) => w.id)).toEqual(['main']);
    expect(filterWorktrees(twenty, { ...EMPTY_FILTER, query: 'shop.worktrees/MEA-119' }, facts()).map((w) => w.id)).toEqual(['w19']);
  });

  it('filters by state group and sandbox, combined with the search', () => {
    const list = [wt('a', 'a', { state: 'failed' }), wt('b', 'b', { state: 'creating' }), wt('c', 'c'), wt('d', 'd')];
    const f = facts({ c: { running: true } });
    expect(filterWorktrees(list, { ...EMPTY_FILTER, states: ['failed', 'busy'] }, f).map((w) => w.id)).toEqual(['a', 'b']);
    expect(filterWorktrees(list, { ...EMPTY_FILTER, sandbox: ['running'] }, f).map((w) => w.id)).toEqual(['c']);
    expect(filterWorktrees(list, { ...EMPTY_FILTER, sandbox: ['stopped'], states: ['ready'] }, f).map((w) => w.id)).toEqual(['d']);
  });
});

describe('sorting', () => {
  const list = [
    wt('b', 'beta', { updatedAt: '2026-11-03T00:00:00.000Z' }),
    wt('main', null, { updatedAt: '2026-01-01T00:00:00.000Z' }),
    wt('a', 'alpha', { updatedAt: '2026-11-02T00:00:00.000Z', state: 'failed' }),
    wt('c', 'gamma', { updatedAt: '2026-11-01T00:00:00.000Z' }),
  ];
  it('keeps the main folder on top in every mode', () => {
    for (const mode of ['recent', 'name', 'state'] as const) expect(sortWorktrees(list, mode, facts())[0]?.id).toBe('main');
  });
  it('recent uses the newer of last use in this browser and the last state change', () => {
    const r = sortWorktrees(list, 'recent', facts({ c: { lastUsed: '2026-11-04T00:00:00.000Z' } }));
    expect(r.map((w) => w.id)).toEqual(['main', 'c', 'b', 'a']);
  });
  it('name and state', () => {
    expect(sortWorktrees(list, 'name', facts()).map((w) => w.id)).toEqual(['main', 'a', 'b', 'c']);
    expect(sortWorktrees(list, 'state', facts()).map((w) => w.id)).toEqual(['main', 'a', 'b', 'c']);
  });
});

describe('folding', () => {
  const quiet = { defaultFolded: true, stored: undefined, facts: none, focusId: null };
  it('folds by default only with more than 3 branch worktrees', () => {
    expect(foldedByDefault(twenty)).toBe(true);
    expect(foldedByDefault(twenty.slice(0, 4))).toBe(false); // main + 3 branches
  });
  it("uses the user's choice over the default", () => {
    expect(isFolded(twenty[1] as WorktreeView, quiet)).toBe(true);
    expect(isFolded(twenty[1] as WorktreeView, { ...quiet, stored: { folded: false, at: '2026-11-05' } })).toBe(false);
  });
  it('unfolds a worktree that needs the user, unless folded again after that started', () => {
    const attention = { ...none, attentionSince: '2026-11-05T10:00:00.000Z', pending: 1 };
    const w = twenty[1] as WorktreeView;
    expect(isFolded(w, { ...quiet, facts: attention })).toBe(false);
    expect(isFolded(w, { ...quiet, facts: attention, stored: { folded: true, at: '2026-11-05T09:00:00.000Z' } })).toBe(false);
    expect(isFolded(w, { ...quiet, facts: attention, stored: { folded: true, at: '2026-11-05T11:00:00.000Z' } })).toBe(true);
  });
  it('always unfolds the focused worktree', () => {
    expect(isFolded(twenty[1] as WorktreeView, { ...quiet, stored: { folded: true, at: 'z' }, focusId: 'w0' })).toBe(false);
  });
});

describe('highlightParts', () => {
  it('marks every occurrence of every word', () => {
    expect(highlightParts('MEA-12-login-MEA', 'mea log')).toEqual([
      { text: 'MEA', hit: true },
      { text: '-12-', hit: false },
      { text: 'log', hit: true },
      { text: 'in-', hit: false },
      { text: 'MEA', hit: true },
    ]);
    expect(highlightParts('abc', '')).toEqual([{ text: 'abc', hit: false }]);
  });
});

describe('jump to (⌘K)', () => {
  const projects = [
    { id: 'p1', name: 'shop', hostPath: '/Users/dev/shop', worktrees: [wt('m1', null), wt('w1', 'MEA-12-login'), wt('w2', 'fix/MEA-120')] },
    { id: 'p2', name: 'blog', hostPath: '/Users/dev/blog', worktrees: [wt('m2', null), wt('w3', 'mea-12')] },
  ] as unknown as ProjectView[];
  it('lists projects and their branch worktrees, prefix matches first', () => {
    const targets = jumpTargets(projects);
    expect(targets.map((t) => t.label)).toEqual(['shop', 'MEA-12-login', 'fix/MEA-120', 'blog', 'mea-12']);
    expect(searchTargets(targets, 'mea-12').map((t) => t.worktreeId)).toEqual(['w3', 'w1', 'w2']);
    expect(searchTargets(targets, 'blog').map((t) => t.label)).toEqual(['blog', 'mea-12']);
  });
  it('builds deep links', () => {
    expect(deepLink('p1')).toBe('#/project/p1');
    expect(deepLink('p1', 'w 1')).toBe('#/project/p1?worktree=w%201');
  });
});

describe('audit log filter', () => {
  const run = (id: string, patch: Partial<CommandRun>): CommandRun => ({
    id,
    projectId: 'p',
    worktreeId: 'w1',
    branch: 'MEA-1',
    commandId: 'flutter_build',
    paletteId: 'flutter',
    paletteVersion: '1',
    args: {},
    argv: ['flutter', 'build', 'apk'],
    cwd: '/',
    decision: 'auto',
    status: 'finished',
    exitCode: 0,
    stdout: '',
    stderr: '',
    truncated: false,
    error: null,
    startedAt: 'x',
    finishedAt: 'y',
    durationMs: 1,
    ...patch,
  });
  const runs = [
    run('ok', {}),
    run('exit1', { exitCode: 1 }),
    run('denied', { decision: 'denied', status: 'denied', exitCode: null }),
    run('other', { worktreeId: 'w2', commandId: 'npm_test', argv: ['npm', 'test'], branch: 'MEA-2' }),
  ];
  it('groups outcomes', () => {
    expect(runs.map(runOutcome)).toEqual(['ok', 'failed', 'denied', 'ok']);
  });
  it('filters by worktree, command, outcome and text', () => {
    expect(filterRuns(runs, { ...EMPTY_RUN_FILTER, worktreeId: 'w2' }).map((r) => r.id)).toEqual(['other']);
    expect(filterRuns(runs, { ...EMPTY_RUN_FILTER, outcome: 'failed' }).map((r) => r.id)).toEqual(['exit1']);
    expect(filterRuns(runs, { ...EMPTY_RUN_FILTER, text: 'build apk' }).map((r) => r.id)).toEqual(['ok', 'exit1', 'denied']);
    expect(filterRuns(runs, { ...EMPTY_RUN_FILTER, commandId: 'npm_test', text: 'MEA-2' }).map((r) => r.id)).toEqual(['other']);
  });
});

describe('branch completion', () => {
  const b = (name: string, local: boolean, checkedOut = false) => ({ name, local, remotes: local ? [] : ['origin'], checkedOut });
  const branches = [b('develop', true, true), b('feature/MEA-12-login', true), b('MEA-12', false), b('MEA-120-pay', true), b('release/2', false)];
  it('hides checked-out branches and puts names starting with the text first', () => {
    expect(branchMatches(branches, 'mea-12').map((x) => x.name)).toEqual(['MEA-12', 'MEA-120-pay', 'feature/MEA-12-login']);
    expect(branchMatches(branches, 'dev')).toEqual([]);
    expect(branchMatches(branches, '').map((x) => x.name)).toEqual(['feature/MEA-12-login', 'MEA-12', 'MEA-120-pay', 'release/2']);
    expect(branchMatches(branches, '', 2)).toHaveLength(2);
  });
});

describe('isolated mode in the list', () => {
  const list = [wt('main', null), wt('m', 'mounted-one'), wt('i', 'iso-one', { mode: 'isolated', hostPath: null })];
  it('filters by mode, and old stored filters without modes still work', () => {
    expect(filterWorktrees(list, { ...EMPTY_FILTER, modes: ['isolated'] }, facts()).map((w) => w.id)).toEqual(['i']);
    expect(filterWorktrees(list, { query: '', states: [], sandbox: [] }, facts())).toHaveLength(3);
    expect(filterWorktrees(list, { ...EMPTY_FILTER, query: 'isolated' }, facts()).map((w) => w.id)).toEqual(['i']);
  });
  it('jump-to keeps isolated worktrees without a folder', () => {
    const targets = jumpTargets([{ id: 'p', name: 'shop', hostPath: '/s', worktrees: list }] as unknown as ProjectView[]);
    expect(targets.find((t) => t.worktreeId === 'i')?.hostPath).toBeNull();
    expect(searchTargets(targets, 'iso').map((t) => t.worktreeId)).toEqual(['i']);
  });
  it('isolated completion offers branches checked out on the host, but not ones with a worktree', () => {
    const b = (name: string, checkedOut: boolean) => ({ name, local: true, remotes: [], checkedOut });
    const branches = [b('develop', true), b('feature/a', false), b('feature/b', true)];
    expect(branchMatches(branches, '', 50).map((x) => x.name)).toEqual(['feature/a']);
    expect(branchMatches(branches, '', 50, { mode: 'isolated', taken: new Set(['feature/a']) }).map((x) => x.name)).toEqual(['develop', 'feature/b']);
  });
  it('summarises the sandbox git state', () => {
    const git = { checkedAt: 'x', head: 'a', otherBranch: null, upstream: true, ahead: 2, behind: 1, unpushed: 2, changed: 1, untracked: 2, merged: false };
    expect(syncSummary(git)).toEqual({ parts: ['2 commits to push', '1 new on origin', '3 uncommitted'], short: '↑2 ↓1 ±3', work: true });
    expect(syncSummary({ ...git, upstream: false, ahead: 0, unpushed: 1, behind: 0, changed: 0, untracked: 0 }).parts).toEqual(['1 commit to push']);
    expect(syncSummary({ ...git, ahead: 0, behind: 0, changed: 0, untracked: 0 })).toEqual({ parts: ['In sync with origin'], short: null, work: false });
    expect(syncSummary(null).short).toBeNull();
  });
});

describe('jumpTargets with sandboxes', () => {
  it('lists a sandbox by its machine name, linked to its project, and finds it by search', async () => {
    const { jumpTargets, searchTargets } = await import('../src/worktree-list');
    const project = { id: 'prj_1', name: 'shop', hostPath: '/x', worktrees: [] } as never;
    const targets = jumpTargets([project], [{ projectId: 'prj_1', id: 'sbx_1', name: 'hb-shop-sbx-ab12' }, { projectId: 'prj_gone', id: 'sbx_2', name: 'hb-other' }]);
    expect(targets.filter((t) => t.sandboxId)).toEqual([expect.objectContaining({ sandboxId: 'sbx_1', label: 'hb-shop-sbx-ab12', projectName: 'shop', worktreeId: null })]);
    expect(searchTargets(targets, 'sbx-ab').map((t) => t.sandboxId)).toEqual(['sbx_1']);
  });
});

describe('sandbox grouping and filter', () => {
  const wt = (id: string, sandboxId: string | null) =>
    ({ id, branch: id, isDefault: false, mode: 'isolated', hostPath: null, state: 'ready', updatedAt: '', sandbox: sandboxId ? { id: sandboxId, ref: { name: `hb-${sandboxId}` } } : null }) as never;
  const list = [wt('a', 's1'), wt('b', 's2'), wt('c', 's1'), wt('d', null), wt('e', 's1')];
  it('names only sandboxes that hold more than one worktree', async () => {
    const { sharedSandboxes } = await import('../src/worktree-list');
    expect(sharedSandboxes(list)).toEqual([{ id: 's1', name: 'hb-s1', count: 3 }]);
  });
  it('gathers a shared sandbox at its first worktree and leaves the rest in order', async () => {
    const { groupBySandbox } = await import('../src/worktree-list');
    const g = groupBySandbox(list, list);
    expect(g.map((x) => [x.sandbox?.id ?? null, x.items.map((w: { id: string }) => w.id)])).toEqual([['s1', ['a', 'c', 'e']], [null, ['b']], [null, ['d']]]);
  });
  it('groups what is shown by what is shared overall, and filters by sandbox id', async () => {
    const { groupBySandbox, filterWorktrees, EMPTY_FILTER, isFiltering } = await import('../src/worktree-list');
    expect(groupBySandbox([list[0] as never], list)[0]?.sandbox?.id).toBe('s1');
    const f = { ...EMPTY_FILTER, sandboxIds: ['s1'] };
    expect(isFiltering(f)).toBe(true);
    const facts = () => ({ running: false, pending: 0, attentionSince: null, lastUsed: null });
    expect(filterWorktrees(list, f, facts).map((w: { id: string }) => w.id)).toEqual(['a', 'c', 'e']);
  });
});
