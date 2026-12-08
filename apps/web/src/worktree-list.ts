import type { BranchSuggestion, CommandRun, ProjectView, GitState, WorkspaceMode, WorktreeView } from '@hostbridge/core';

/** Pure list logic for the worktree list, the projects list, ⌘K and the audit log. No React. */

export type SortMode = 'recent' | 'name' | 'state';
export type StateFilter = 'ready' | 'failed' | 'busy';
export type SandboxFilter = 'running' | 'stopped';

export interface ListFilter {
  query: string;
  states: StateFilter[];
  sandbox: SandboxFilter[];
  /** Optional: filters stored before isolated mode have none. */
  modes?: WorkspaceMode[];
  /** Optional: only worktrees of these sandboxes (by id). */
  sandboxIds?: string[];
}

export const EMPTY_FILTER: ListFilter = { query: '', states: [], sandbox: [], modes: [] };

export const isFiltering = (f: ListFilter) => f.query.trim() !== '' || f.states.length > 0 || f.sandbox.length > 0 || (f.modes?.length ?? 0) > 0 || (f.sandboxIds?.length ?? 0) > 0;

/** What the list knows about a worktree besides the worktree itself. */
export interface WorktreeFacts {
  /** The agent link is up, so the sandbox runs. */
  running: boolean;
  /** Approvals and command requests waiting for the user. */
  pending: number;
  /** Since when it needs the user (failed, creating, or the oldest pending item); null when it does not. */
  attentionSince: string | null;
  /** Last time the user opened or used it from this browser. */
  lastUsed: string | null;
}

/** A remembered fold: the user's choice and when it was made. */
export interface StoredFold {
  folded: boolean;
  at: string;
}

export const FOLD_THRESHOLD = 3;

export const label = (w: WorktreeView) => (w.isDefault ? 'Main folder' : (w.branch ?? ''));

const tokens = (query: string) => query.toLowerCase().split(/\s+/).filter(Boolean);

/** Every word of the query appears somewhere in the text (case-insensitive). */
export function matchesText(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  return tokens(query).every((t) => hay.includes(t));
}

export function matchesWorktree(w: WorktreeView, query: string): boolean {
  return matchesText([label(w), w.branch ?? '', w.hostPath ?? '', w.mode, w.sandbox?.ref.name ?? ''].join(' '), query);
}

export function stateGroup(state: WorktreeView['state']): StateFilter {
  return state === 'ready' ? 'ready' : state === 'failed' ? 'failed' : 'busy';
}

export function filterWorktrees(list: WorktreeView[], filter: ListFilter, facts: (w: WorktreeView) => WorktreeFacts): WorktreeView[] {
  return list.filter((w) => {
    if (filter.query.trim() && !matchesWorktree(w, filter.query)) return false;
    if (filter.states.length && !filter.states.includes(stateGroup(w.state))) return false;
    if (filter.modes?.length && !filter.modes.includes(w.mode)) return false;
    if (filter.sandboxIds?.length && !(w.sandbox && filter.sandboxIds.includes(w.sandbox.id))) return false;
    if (filter.sandbox.length) {
      const running = facts(w).running;
      if (!filter.sandbox.includes(running ? 'running' : 'stopped')) return false;
    }
    return true;
  });
}

const stateRank: Record<StateFilter, number> = { failed: 0, busy: 1, ready: 2 };
const lastActive = (w: WorktreeView, f: WorktreeFacts) => (f.lastUsed && f.lastUsed > w.updatedAt ? f.lastUsed : w.updatedAt);

/** The main folder stays on top; the rest is sorted by the chosen mode. */
export function sortWorktrees(list: WorktreeView[], mode: SortMode, facts: (w: WorktreeView) => WorktreeFacts): WorktreeView[] {
  const byName = (a: WorktreeView, b: WorktreeView) => label(a).localeCompare(label(b));
  return [...list].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    if (mode === 'name') return byName(a, b);
    if (mode === 'state') return stateRank[stateGroup(a.state)] - stateRank[stateGroup(b.state)] || byName(a, b);
    return lastActive(b, facts(b)).localeCompare(lastActive(a, facts(a))) || byName(a, b);
  });
}

/** Sandboxes that hold more than one worktree of the project, with their names. */
export function sharedSandboxes(all: WorktreeView[]): { id: string; name: string; count: number }[] {
  const by = new Map<string, { id: string; name: string; count: number }>();
  for (const w of all) {
    if (!w.sandbox) continue;
    const e = by.get(w.sandbox.id) ?? { id: w.sandbox.id, name: w.sandbox.ref.name, count: 0 };
    e.count++;
    by.set(w.sandbox.id, e);
  }
  return [...by.values()].filter((e) => e.count > 1);
}

export interface WorktreeGroup {
  /** The shared sandbox the items live in; null for worktrees that have one to themselves. */
  sandbox: { id: string; name: string } | null;
  items: WorktreeView[];
}

/**
 * Worktrees of a shared sandbox sit together under it, at the place of the first
 * of them; the others keep the list's order. `all` says which sandboxes are shared.
 */
export function groupBySandbox(shown: WorktreeView[], all: WorktreeView[]): WorktreeGroup[] {
  const shared = new Map(sharedSandboxes(all).map((s) => [s.id, s]));
  const groups: WorktreeGroup[] = [];
  const open = new Map<string, WorktreeGroup>();
  for (const w of shown) {
    const s = w.sandbox ? shared.get(w.sandbox.id) : undefined;
    if (!s) {
      groups.push({ sandbox: null, items: [w] });
      continue;
    }
    let g = open.get(s.id);
    if (!g) {
      g = { sandbox: { id: s.id, name: s.name }, items: [] };
      open.set(s.id, g);
      groups.push(g);
    }
    g.items.push(w);
  }
  return groups;
}

/** Folded by default once there are more than FOLD_THRESHOLD branch worktrees. */
export function foldedByDefault(list: WorktreeView[]): boolean {
  return list.filter((w) => !w.isDefault).length > FOLD_THRESHOLD;
}

/**
 * A worktree that needs the user unfolds by itself, unless the user folded it
 * again after that started. A focused worktree (deep link, just created) is
 * always unfolded. Otherwise the user's last choice, else the default.
 */
export function isFolded(
  w: WorktreeView,
  opts: { defaultFolded: boolean; stored: StoredFold | undefined; facts: WorktreeFacts; focusId: string | null },
): boolean {
  if (opts.focusId === w.id) return false;
  const { stored, facts } = opts;
  if (facts.attentionSince && (!stored || stored.at < facts.attentionSince)) return false;
  return stored ? stored.folded : opts.defaultFolded;
}

/** Splits text into plain and matching parts, for highlighting search hits. */
export function highlightParts(text: string, query: string): { text: string; hit: boolean }[] {
  const words = tokens(query);
  if (!words.length || !text) return [{ text, hit: false }];
  const lower = text.toLowerCase();
  const hit = new Array<boolean>(text.length).fill(false);
  for (const word of words) {
    for (let i = lower.indexOf(word); i >= 0; i = lower.indexOf(word, i + 1)) hit.fill(true, i, i + word.length);
  }
  const parts: { text: string; hit: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = parts.at(-1);
    if (last && last.hit === hit[i]) last.text += text[i];
    else parts.push({ text: text[i] as string, hit: hit[i] as boolean });
  }
  return parts;
}

/** One entry of the ⌘K switcher: a project, or one of its worktrees. */
export interface JumpTarget {
  projectId: string;
  projectName: string;
  worktreeId: string | null;
  /** Set for a sandbox (then `worktreeId` is null and `label` is the machine's name). */
  sandboxId?: string;
  label: string;
  /** null: an isolated worktree, which has no folder on the host. */
  hostPath: string | null;
}

export function jumpTargets(projects: ProjectView[], sandboxes: { projectId: string; id: string; name: string }[] = []): JumpTarget[] {
  const out: JumpTarget[] = [];
  for (const p of projects) {
    out.push({ projectId: p.id, projectName: p.name, worktreeId: null, label: p.name, hostPath: p.hostPath });
    for (const w of p.worktrees) {
      if (w.isDefault) continue;
      out.push({ projectId: p.id, projectName: p.name, worktreeId: w.id, label: w.branch ?? '', hostPath: w.hostPath });
    }
  }
  for (const s of sandboxes) {
    const p = projects.find((x) => x.id === s.projectId);
    if (p) out.push({ projectId: p.id, projectName: p.name, worktreeId: null, sandboxId: s.id, label: s.name, hostPath: null });
  }
  return out;
}

/** Matches on label and project name; a label that starts with the query ranks first. */
export function searchTargets(targets: JumpTarget[], query: string, limit = 20): JumpTarget[] {
  const q = query.trim().toLowerCase();
  if (!q) return targets.slice(0, limit);
  const scored = targets
    .filter((t) => matchesText(`${t.label} ${t.projectName} ${t.hostPath ?? ''}`, q))
    .map((t) => {
      const l = t.label.toLowerCase();
      const score = l === q ? 0 : l.startsWith(q) ? 1 : l.includes(q) ? 2 : 3;
      return { t, score };
    });
  scored.sort((a, b) => a.score - b.score || a.t.label.localeCompare(b.t.label));
  return scored.slice(0, limit).map((s) => s.t);
}

export function deepLink(projectId: string, worktreeId?: string | null): string {
  return `#/project/${projectId}${worktreeId ? `?worktree=${encodeURIComponent(worktreeId)}` : ''}`;
}

export type RunOutcome = 'ok' | 'failed' | 'denied' | 'open';

/** The audit log's status filter groups. */
export function runOutcome(r: CommandRun): RunOutcome {
  if (r.decision === 'denied' || r.decision === 'expired' || r.decision === 'policy-deny' || r.status === 'denied') return 'denied';
  if (r.status === 'failed' || (r.status === 'finished' && r.exitCode !== 0)) return 'failed';
  if (r.status === 'finished') return 'ok';
  return 'open';
}

export interface RunFilter {
  worktreeId: string;
  commandId: string;
  outcome: RunOutcome | '';
  text: string;
}

export const EMPTY_RUN_FILTER: RunFilter = { worktreeId: '', commandId: '', outcome: '', text: '' };

export function filterRuns(runs: CommandRun[], f: RunFilter): CommandRun[] {
  return runs.filter(
    (r) =>
      (!f.worktreeId || r.worktreeId === f.worktreeId) &&
      (!f.commandId || r.commandId === f.commandId) &&
      (!f.outcome || runOutcome(r) === f.outcome) &&
      (!f.text.trim() || matchesText(`${r.commandId} ${r.argv.join(' ')} ${r.branch ?? ''}`, f.text)),
  );
}

/**
 * Branches for the completion list under the new-worktree field: ones that can
 * get a worktree, matching every typed word, names that start with the text
 * first. Empty text lists all (local first). Mounted worktrees need a branch
 * that no host folder has checked out; isolated ones only one without a
 * HostBridge worktree (`taken`), as their clone is not a host folder.
 */
export function branchMatches(
  branches: BranchSuggestion[],
  text: string,
  limit = 50,
  opts: { mode?: WorkspaceMode; taken?: ReadonlySet<string> } = {},
): BranchSuggestion[] {
  const q = text.trim().toLowerCase();
  const free = branches.filter((b) => (opts.mode === 'isolated' ? !opts.taken?.has(b.name) : !b.checkedOut));
  if (!q) return free.slice(0, limit);
  return free
    .filter((b) => matchesText(b.name, q))
    .map((b) => ({ b, score: b.name.toLowerCase() === q ? 0 : b.name.toLowerCase().startsWith(q) ? 1 : 2 }))
    .sort((x, y) => x.score - y.score || Number(y.b.local) - Number(x.b.local) || x.b.name.localeCompare(y.b.name))
    .slice(0, limit)
    .map((x) => x.b);
}

/** An isolated sandbox's git state in words, for the card and its folded row. */
export function syncSummary(git: GitState | null | undefined): { parts: string[]; short: string | null; work: boolean } {
  if (!git) return { parts: [], short: null, work: false };
  // Without origin/<branch>, every commit on no remote is still to push.
  const toPush = git.upstream ? git.ahead : git.unpushed;
  const changed = git.changed + git.untracked;
  const parts: string[] = [];
  if (toPush) parts.push(`${toPush} commit${toPush === 1 ? '' : 's'} to push`);
  if (git.behind) parts.push(`${git.behind} new on origin`);
  if (changed) parts.push(`${changed} uncommitted`);
  if (!parts.length) parts.push(git.upstream ? 'In sync with origin' : git.head ? 'Nothing to push yet' : 'Branch not created yet');
  const short = [toPush ? `↑${toPush}` : '', git.behind ? `↓${git.behind}` : '', changed ? `±${changed}` : ''].filter(Boolean).join(' ') || null;
  return { parts, short, work: toPush > 0 || changed > 0 };
}
