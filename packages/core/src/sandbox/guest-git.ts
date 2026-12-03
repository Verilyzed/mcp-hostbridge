/**
 * Git inside an isolated sandbox. The daemon runs these POSIX sh scripts through
 * `SandboxProvider.exec`; values are passed as positional parameters, never
 * interpolated. Bundles travel on stdin/stdout. Everything the sandbox prints is
 * untrusted: parsers accept only the expected shape and fail closed.
 * See "Isolated mode" in docs/design.md.
 */

/** In the sandbox, `origin` points at this URL; `git-remote-hostbridge` only explains what to use instead. */
export const SANDBOX_ORIGIN_URL = 'hostbridge://origin';

const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/** Refs the host keeps in sync in the sandbox: remote-tracking branches and tags. */
const SYNCED_REF = /^refs\/(remotes\/[A-Za-z0-9._-]+|tags)\/[A-Za-z0-9._/-]+$/;

/** How the worktree's branch starts in the sandbox; same rules as `git worktree add` on the host. */
export type BranchStart =
  | { how: 'existing' }
  | { how: 'track'; ref: string }
  | { how: 'new'; ref: string };

const PREPARE = `
set -eu
mkdir -p "$1"
chown "$2": "$1"
`;

/** Runs as root: an empty /workspace owned by the sandbox's user. */
export function prepareWorkspaceArgv(workspace: string, user: string): string[] {
  return ['/bin/sh', '-c', PREPARE, 'hb-workspace-prepare', workspace, user];
}

const SEED = `
set -eu
ws="$1"; branch="$2"; how="$3"; start="$4"; name="$5"; email="$6"
export GIT_TERMINAL_PROMPT=0
cd "$ws"
if [ -d .git ] && [ "$(git symbolic-ref -q --short HEAD || true)" = "$branch" ] && git rev-parse -q --verify HEAD >/dev/null; then
  cat >/dev/null
  echo "seed=already"
  exit 0
fi
tmp=$(mktemp /tmp/hb-seed.XXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
[ -d .git ] || git -c init.defaultBranch=hostbridge-unborn init -q .
if [ -n "$name" ]; then git config user.name "$name"; fi
if [ -n "$email" ]; then git config user.email "$email"; fi
git config remote.origin.url ${SANDBOX_ORIGIN_URL}
git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
if [ -s "$tmp" ]; then
  git fetch -q --no-tags --no-write-fetch-head "$tmp" '+refs/remotes/*:refs/remotes/*' '+refs/tags/*:refs/tags/*' '+refs/heads/*:refs/heads/*'
fi
case "$how" in
  existing) git checkout -q "$branch" ;;
  track) git checkout -q --track -b "$branch" "$start" ;;
  new) git checkout -q --no-track -b "$branch" "$start" ;;
  *) echo "unknown start $how" >&2; exit 2 ;;
esac
if [ "$how" = existing ] && git rev-parse -q --verify "refs/remotes/origin/$branch" >/dev/null; then
  git branch -q --set-upstream-to="origin/$branch" "$branch"
fi
echo "seed=done"
`;

/**
 * Runs as the sandbox's user with the seed bundle on stdin: `git init` in the
 * workspace, the host's remote-tracking refs (and the branch or base, if local
 * on the host), then checks out the branch. Idempotent: a seeded workspace is left alone.
 */
export function seedArgv(
  workspace: string,
  branch: string,
  start: BranchStart,
  identity: { name: string; email: string },
): string[] {
  const ref = start.how === 'existing' ? '' : start.ref;
  return ['/bin/sh', '-c', SEED, 'hb-git-seed', workspace, branch, start.how, ref, identity.name, identity.email];
}

const SEED_WORKTREE = `
set -eu
repo="$1"; wt="$2"; branch="$3"; how="$4"; start="$5"; name="$6"; email="$7"
export GIT_TERMINAL_PROMPT=0
if [ -e "$wt/.git" ] && [ "$(git -C "$wt" symbolic-ref -q --short HEAD || true)" = "$branch" ] && git -C "$wt" rev-parse -q --verify HEAD >/dev/null; then
  cat >/dev/null
  echo "seed=already"
  exit 0
fi
tmp=$(mktemp /tmp/hb-seed.XXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
mkdir -p "$repo"
[ -e "$repo/.git" ] || git -c init.defaultBranch=hostbridge-unborn init -q "$repo"
cd "$repo"
if [ -n "$name" ]; then git config user.name "$name"; fi
if [ -n "$email" ]; then git config user.email "$email"; fi
git config remote.origin.url ${SANDBOX_ORIGIN_URL}
git config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
if [ -s "$tmp" ]; then
  # Mirrors are replaced; local branches only added: another worktree may have one checked out.
  git fetch -q --no-tags --no-write-fetch-head "$tmp" '+refs/remotes/*:refs/remotes/*' '+refs/tags/*:refs/tags/*' '+refs/heads/*:refs/hostbridge-seed/*'
  git for-each-ref --format='%(refname)' refs/hostbridge-seed | while read -r r; do
    b=\${r#refs/hostbridge-seed/}
    git rev-parse -q --verify "refs/heads/$b" >/dev/null || git update-ref "refs/heads/$b" "$r"
    git update-ref -d "$r"
  done
fi
git worktree prune
if git rev-parse -q --verify "refs/heads/$branch" >/dev/null; then how=existing; fi
case "$how" in
  existing) git worktree add -q "$wt" "$branch" ;;
  track) git worktree add -q --track -b "$branch" "$wt" "$start" ;;
  new) git worktree add -q --no-track -b "$branch" "$wt" "$start" ;;
  *) echo "unknown start $how" >&2; exit 2 ;;
esac
if [ "$how" = existing ] && git rev-parse -q --verify "refs/remotes/origin/$branch" >/dev/null; then
  git branch -q --set-upstream-to="origin/$branch" "$branch"
fi
echo "seed=done"
`;

/**
 * Runs as the sandbox's user with the seed bundle on stdin: the sandbox's one
 * clone at `repo` (created on first use, with the host's remote-tracking refs and
 * tags, and the branch or its base if local on the host), then `git worktree add`
 * of the branch at `worktree`. Idempotent; later worktrees of the same sandbox reuse the clone.
 */
export function seedWorktreeArgv(
  repo: string,
  worktree: string,
  branch: string,
  start: BranchStart,
  identity: { name: string; email: string },
): string[] {
  const ref = start.how === 'existing' ? '' : start.ref;
  return ['/bin/sh', '-c', SEED_WORKTREE, 'hb-git-seed', repo, worktree, branch, start.how, ref, identity.name, identity.email];
}

const UNLINK = `
set -eu
root="$3"
case "$2" in
  "$root"/.repo|"$root"/.repo/*) echo "not a worktree folder: $2" >&2; exit 2 ;;
  "$root"/?*) ;;
  *) echo "not a worktree folder: $2" >&2; exit 2 ;;
esac
cd "$1"
git worktree remove --force "$2" 2>/dev/null || { rm -rf -- "$2"; git worktree prune; }
echo "unlink=done"
`;

/** Runs as the sandbox's user: removes one worktree folder (below `root`, never the clone) of the shared clone; its branch stays. */
export function unlinkWorktreeArgv(repo: string, worktree: string, root: string): string[] {
  return ['/bin/sh', '-c', UNLINK, 'hb-git-unlink', repo, worktree, root];
}

const STATUS = `
set -u
echo "status=v1"
if ! cd "$1" 2>/dev/null || [ ! -e .git ]; then echo "workspace=missing"; echo "end=v1"; exit 0; fi
b="$2"; main="$3"
export GIT_OPTIONAL_LOCKS=0
echo "workspace=ok"
echo "current=$(git symbolic-ref -q --short HEAD || true)"
echo "head=$(git rev-parse -q --verify "refs/heads/$b" || true)"
up="refs/remotes/origin/$b"
if git rev-parse -q --verify "$up" >/dev/null && git rev-parse -q --verify "refs/heads/$b" >/dev/null; then
  echo "upstream=origin/$b"
  echo "ahead=$(git rev-list --count "$up..refs/heads/$b")"
  echo "behind=$(git rev-list --count "refs/heads/$b..$up")"
fi
if git rev-parse -q --verify "refs/heads/$b" >/dev/null; then
  echo "unpushed=$(git rev-list --count "refs/heads/$b" --not --remotes)"
  if [ -n "$main" ] && git rev-parse -q --verify "refs/remotes/origin/$main" >/dev/null \\
    && git merge-base --is-ancestor "refs/heads/$b" "refs/remotes/origin/$main"; then echo "merged=yes"; else echo "merged=no"; fi
fi
# Everything else only this clone has: commits on other branches or a detached HEAD, and stashes.
set -- --branches
if git rev-parse -q --verify HEAD >/dev/null; then set -- "$@" HEAD; fi
set -- "$@" --not --remotes
if git rev-parse -q --verify "refs/heads/$b" >/dev/null; then set -- "$@" "refs/heads/$b"; fi
if n=$(git rev-list --count "$@" 2>/dev/null); then echo "otherunpushed=$n"; fi
if s=$(git stash list 2>/dev/null); then echo "stashes=$(printf '%s' "$s" | grep -c . || true)"; fi
git status --porcelain=v1 --untracked-files=all 2>/dev/null | head -n 500 | sed 's/^/file=/'
git for-each-ref --format='ref=%(objectname) %(refname)' refs/remotes refs/tags
echo "end=v1"
`;

/** Runs as the sandbox's user; prints `key=value` lines, parsed by `parseSandboxGitStatus`. */
export function statusArgv(workspace: string, branch: string, defaultBranch: string | null): string[] {
  return ['/bin/sh', '-c', STATUS, 'hb-git-status', workspace, branch, defaultBranch ?? ''];
}

/** What the sandbox says about its clone. Untrusted: shown to the user, never used to decide what runs. */
export interface SandboxGitStatus {
  /** false: /workspace has no clone (not seeded, or removed by the agent). */
  workspace: boolean;
  /** The checked-out branch; may differ from the worktree's. */
  current: string | null;
  /** The worktree's branch in the sandbox; null if it does not exist there. */
  head: string | null;
  /** `origin/<branch>` exists in the sandbox. */
  upstream: boolean;
  /** Commits on the branch that are not on `origin/<branch>`. */
  ahead: number;
  /** Commits on `origin/<branch>` the branch does not have. */
  behind: number;
  /** Commits on no remote at all: lost if the sandbox goes away. */
  unpushed: number;
  /** The branch is contained in `origin/<default branch>`. */
  merged: boolean;
  /** Commits on other local branches or a detached HEAD that are on no remote; null if they could not be counted. */
  otherUnpushed: number | null;
  /** Stash entries; null if they could not be counted. */
  stashes: number | null;
  /** Changed tracked files, as `XY path`. */
  uncommitted: string[];
  untracked: string[];
  /** The sandbox's remote-tracking refs and tags, to send only what it lacks. */
  refs: { ref: string; sha: string }[];
}

const count = (v: string | undefined) => {
  const n = Number.parseInt(v ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

const countOrNull = (v: string | undefined) => (v !== undefined && /^\d+$/.test(v) ? Number(v) : null);

/** Parses `statusArgv` output; null when it is incomplete or malformed. */
export function parseSandboxGitStatus(stdout: string): SandboxGitStatus | null {
  const lines = stdout.split('\n');
  if (lines[0]?.trim() !== 'status=v1' || !lines.some((l) => l.trim() === 'end=v1')) return null;
  const one = new Map<string, string>();
  const status: SandboxGitStatus = {
    workspace: false,
    current: null,
    head: null,
    upstream: false,
    ahead: 0,
    behind: 0,
    unpushed: 0,
    merged: false,
    otherUnpushed: null,
    stashes: null,
    uncommitted: [],
    untracked: [],
    refs: [],
  };
  for (const line of lines) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    if (key === 'file') {
      if (value.startsWith('?? ')) status.untracked.push(value.slice(3));
      else if (value.length > 3) status.uncommitted.push(`${value.slice(0, 2).trim()} ${value.slice(3)}`);
    } else if (key === 'ref') {
      const [sha, ref] = value.split(' ');
      if (sha && ref && SHA.test(sha) && isSyncedRef(ref)) status.refs.push({ ref, sha });
    } else if (!one.has(key)) one.set(key, value.trim());
  }
  status.workspace = one.get('workspace') === 'ok';
  status.current = one.get('current') || null;
  const head = one.get('head') ?? '';
  status.head = SHA.test(head) ? head : null;
  status.upstream = one.has('upstream');
  status.ahead = count(one.get('ahead'));
  status.behind = count(one.get('behind'));
  status.unpushed = count(one.get('unpushed'));
  status.merged = one.get('merged') === 'yes';
  status.otherUnpushed = countOrNull(one.get('otherunpushed'));
  status.stashes = countOrNull(one.get('stashes'));
  return status;
}

const BUNDLE_OUT = `
set -eu
cd "$1"
git bundle create -q - "refs/heads/$2" --not --remotes
`;

/** Runs as the sandbox's user: a bundle of the branch's commits that are on no remote, on stdout. */
export function bundleOutArgv(workspace: string, branch: string): string[] {
  return ['/bin/sh', '-c', BUNDLE_OUT, 'hb-git-bundle-out', workspace, branch];
}

const FETCH_IN = `
set -eu
cd "$1"
export GIT_TERMINAL_PROMPT=0
tmp=$(mktemp /tmp/hb-fetch.XXXXXX)
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
if [ -s "$tmp" ]; then
  git fetch -q --no-tags --no-write-fetch-head "$tmp" '+refs/remotes/*:refs/remotes/*' '+refs/tags/*:refs/tags/*'
fi
printf '%s' "$2" | git update-ref --stdin
b="$3"
if [ -n "$b" ] && git rev-parse -q --verify "refs/heads/$b" >/dev/null && git rev-parse -q --verify "refs/remotes/origin/$b" >/dev/null \\
  && ! git rev-parse -q --verify "$b@{upstream}" >/dev/null 2>&1; then
  git branch -q --set-upstream-to="origin/$b" "$b"
fi
echo "fetch=done"
`;

/** One change to the sandbox's remote-tracking refs or tags. */
export type RefUpdate = { ref: string; sha: string } | { ref: string; delete: true };

/**
 * Runs as the sandbox's user with a bundle (possibly empty) on stdin: fetches
 * it, then sets the remote-tracking refs and tags exactly as listed, and gives the
 * branch an upstream once `origin/<branch>` exists.
 */
export function fetchInArgv(workspace: string, updates: readonly RefUpdate[], branch: string): string[] {
  const lines = updates.map((u) => {
    if (!isSyncedRef(u.ref)) throw new Error(`not a remote-tracking ref or tag: ${u.ref}`);
    if ('delete' in u) return `delete ${u.ref}\n`;
    if (!SHA.test(u.sha)) throw new Error(`not a commit id: ${u.sha}`);
    return `update ${u.ref} ${u.sha}\n`;
  });
  return ['/bin/sh', '-c', FETCH_IN, 'hb-git-fetch-in', workspace, lines.join(''), branch];
}

/** True when `sha` is a full commit id. */
export const isCommitId = (sha: string) => SHA.test(sha);
/** True for `refs/remotes/<remote>/<branch>` (not `…/HEAD`) and `refs/tags/<tag>`. */
export function isSyncedRef(ref: string): boolean {
  return SYNCED_REF.test(ref) && !ref.includes('..') && !(ref.startsWith('refs/remotes/') && ref.endsWith('/HEAD'));
}
