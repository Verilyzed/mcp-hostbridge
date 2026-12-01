import type { CommandRun } from '../domain/audit';
import { errors, type DomainError } from '../domain/errors';
import type { Project } from '../domain/project';
import { err, ok, type Result } from '../domain/result';
import { type ExecOpts, type Sandbox, type SandboxGit, WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';
import {
  type BranchStart,
  bundleOutArgv,
  fetchInArgv,
  isRemoteRef,
  parseSandboxGitStatus,
  prepareWorkspaceArgv,
  type RefUpdate,
  type SandboxGitStatus,
  seedArgv,
  statusArgv,
} from '../sandbox/guest-git';
import type { CoreDeps } from './deps';
import { type AgentContext, createRunEngine, DecisionGate } from './run-engine';
import { resolveBranchStart, toDomainError } from './shared';

/**
 * Git for isolated worktrees: the sandbox holds its own clone; the host moves
 * commits in and out as bundles and talks to the remote with its own
 * credentials. See "Isolated mode" in docs/design.md.
 */

const WS = WORKSPACE_GUEST_PATH;
const REMOTE = 'origin';

/** HostBridge's own refs for a worktree in the host repository (never a branch or remote). */
export const hostbridgeRefPrefix = (worktreeId: string) => `refs/hostbridge/${worktreeId}/`;

async function guestUser(deps: CoreDeps, sandbox: Sandbox): Promise<string> {
  if (sandbox.guestUser) return sandbox.guestUser;
  const who = await deps.provider.exec(sandbox.ref, ['id', '-un'], { timeoutMs: 30_000 });
  return who.stdout.trim() || 'root';
}

/** Runs a script in the sandbox; a non-zero exit becomes an error with the end of its output. */
async function check(deps: CoreDeps, sandbox: Sandbox, label: string, argv: string[], opts: ExecOpts) {
  const r = await deps.provider.exec(sandbox.ref, argv, { cwd: '/', timeoutMs: 120_000, ...opts });
  if (r.exitCode !== 0) {
    const detail = (r.stderr || r.stdout).trim().split('\n').slice(-4).join(' | ');
    throw new Error(`${label} in the sandbox exited with ${r.exitCode}${detail ? `: ${detail}` : ''}`);
  }
  return r;
}

async function withTemp<T>(deps: CoreDeps, label: string, fn: (path: string) => Promise<T>): Promise<T> {
  const file = await deps.tempFiles.create(label);
  try {
    return await fn(file.path);
  } finally {
    await file.dispose();
  }
}

/**
 * Seeds an isolated worktree's /workspace: the host's remote-tracking refs (and
 * the branch or its base, when only local on the host) go in as one bundle;
 * the sandbox checks out the branch like `git worktree add` would. Idempotent.
 */
export async function seedWorkspace(deps: CoreDeps, project: Project, worktree: Worktree, sandbox: Sandbox): Promise<void> {
  const branch = worktree.branch;
  if (!branch) throw new Error('an isolated worktree needs a branch');
  const repo = project.hostPath;
  // Offline is fine: the sandbox then starts from what the host already has.
  await deps.git.fetchRemote(repo, REMOTE).catch(() => {});
  const remotes = (await deps.git.listRefs(repo, 'refs/remotes/')).map((r) => r.ref).filter(isRemoteRef);
  const start = await resolveBranchStart(deps, repo, worktree);
  const local: string[] = [];
  let sandboxStart: BranchStart;
  if (!start.create) {
    sandboxStart = { how: 'existing' };
    local.push(`refs/heads/${branch}`);
  } else if (start.track) {
    sandboxStart = { how: 'track', ref: `refs/remotes/${start.track.remote}/${start.track.branch}` };
  } else if (start.base) {
    sandboxStart = { how: 'new', ref: start.base };
    if (start.base.startsWith('refs/heads/')) local.push(start.base);
  } else {
    const main = (await deps.git.repoInfo(repo))?.defaultBranch;
    if (!main) throw new Error('the repository has no default branch to start from');
    const onRemote = `refs/remotes/${REMOTE}/${main}`;
    if (remotes.includes(onRemote)) sandboxStart = { how: 'new', ref: onRemote };
    else {
      sandboxStart = { how: 'new', ref: `refs/heads/${main}` };
      local.push(`refs/heads/${main}`);
    }
  }
  const identity = await deps.git.identity(repo);
  const user = await guestUser(deps, sandbox);
  await withTemp(deps, 'seed', async (file) => {
    if (!(await deps.git.createBundle(repo, file, [...remotes, ...local], []))) {
      throw new Error('the repository has no commits to copy into the sandbox');
    }
    await check(deps, sandbox, 'workspace setup', prepareWorkspaceArgv(WS, user), { user: 'root' });
    await check(deps, sandbox, 'git seed', seedArgv(WS, branch, sandboxStart, identity), {
      user,
      stdinFile: file,
      timeoutMs: 15 * 60_000,
    });
  });
  await readStatus(deps, project, worktree, sandbox).catch(() => null);
}

/** Asks the sandbox for its clone's state and stores the summary on the sandbox. */
async function readStatus(deps: CoreDeps, project: Project, worktree: Worktree, sandbox: Sandbox): Promise<SandboxGitStatus> {
  const branch = worktree.branch ?? '';
  const main = (await deps.git.repoInfo(project.hostPath))?.defaultBranch ?? null;
  const r = await deps.provider.exec(sandbox.ref, statusArgv(WS, branch, main), {
    user: await guestUser(deps, sandbox),
    cwd: '/',
    timeoutMs: 60_000,
  });
  const status = parseSandboxGitStatus(r.stdout);
  if (!status) throw new Error(`the sandbox's git status could not be read${r.stderr.trim() ? `: ${r.stderr.trim().slice(-300)}` : ''}`);
  if (!status.workspace) throw new Error(`${WS} in the sandbox has no git clone`);
  const git: SandboxGit = {
    checkedAt: deps.clock.now().toISOString(),
    head: status.head,
    otherBranch: status.current && status.current !== branch ? status.current : null,
    upstream: status.upstream,
    ahead: status.ahead,
    behind: status.behind,
    unpushed: status.unpushed,
    changed: status.uncommitted.length,
    untracked: status.untracked.length,
    merged: status.merged,
  };
  const fresh = await deps.sandboxes.getByWorktree(worktree.id);
  if (fresh) await deps.sandboxes.save({ ...fresh, git });
  deps.events.publish({ type: 'SandboxGitChanged', at: git.checkedAt, projectId: project.id, worktreeId: worktree.id });
  return status;
}

export interface FetchResult {
  /** The host reached the remote; false: only what the host already had was sent. */
  remoteFetched: boolean;
  warning: string | null;
  /** Remote-tracking refs that changed in the sandbox. */
  updatedRefs: number;
  git: SandboxGit | null;
}

/** Sets the sandbox's `refs/remotes/*` to the host's, sending only the commits it lacks. */
async function syncRemotes(
  deps: CoreDeps,
  project: Project,
  worktree: Worktree,
  sandbox: Sandbox,
  network: boolean,
): Promise<FetchResult> {
  const repo = project.hostPath;
  let warning: string | null = null;
  let remoteFetched = false;
  if (network) {
    try {
      await deps.git.fetchRemote(repo, REMOTE);
      remoteFetched = true;
    } catch (e) {
      warning = `Could not fetch from ${REMOTE} (${e instanceof Error ? e.message : String(e)}); the sandbox got what the host already had`;
    }
  }
  const before = await readStatus(deps, project, worktree, sandbox);
  const host = (await deps.git.listRefs(repo, 'refs/remotes/')).filter((r) => isRemoteRef(r.ref));
  const inSandbox = new Map(before.remotes.map((r) => [r.ref, r.sha]));
  const onHost = new Set(host.map((r) => r.ref));
  const updates: RefUpdate[] = [];
  for (const r of host) if (inSandbox.get(r.ref) !== r.sha) updates.push({ ref: r.ref, sha: r.sha });
  for (const r of before.remotes) if (!onHost.has(r.ref)) updates.push({ ref: r.ref, delete: true });
  if (updates.length === 0) {
    return { remoteFetched, warning, updatedRefs: 0, git: (await deps.sandboxes.getByWorktree(worktree.id))?.git ?? null };
  }

  // Commits the sandbox has and the host knows: the bundle leaves them out.
  const candidates = [...new Set([...before.remotes.map((r) => r.sha), ...(before.head ? [before.head] : [])])];
  const exclude = await deps.git.knownCommits(repo, candidates);
  const send = updates.flatMap((u) => ('sha' in u ? [u.ref] : []));
  await withTemp(deps, 'fetch', async (file) => {
    if (send.length) await deps.git.createBundle(repo, file, send, exclude);
    await check(deps, sandbox, 'git fetch', fetchInArgv(WS, updates, worktree.branch ?? ''), {
      user: await guestUser(deps, sandbox),
      stdinFile: file,
      timeoutMs: 15 * 60_000,
    });
  });
  await readStatus(deps, project, worktree, sandbox);
  return { remoteFetched, warning, updatedRefs: updates.length, git: (await deps.sandboxes.getByWorktree(worktree.id))?.git ?? null };
}

export interface PushResult {
  branch: string;
  sha: string;
  git: SandboxGit | null;
}

/**
 * Pushes the worktree's branch from the sandbox to the remote: the sandbox
 * writes a bundle, the host verifies it into a hidden ref and pushes that as
 * the same branch, never forced.
 */
async function pushBranch(
  deps: CoreDeps,
  project: Project,
  worktree: Worktree,
  sandbox: Sandbox,
): Promise<Result<PushResult, DomainError>> {
  const branch = worktree.branch ?? '';
  const repo = project.hostPath;
  const status = await readStatus(deps, project, worktree, sandbox);
  if (!status.head) return err(errors.invalidArguments([{ path: 'branch', message: `${branch} does not exist in the sandbox` }]));
  let from = status.head;
  if ((await deps.git.knownCommits(repo, [status.head])).length === 0) {
    from = await withTemp(deps, 'push', async (file) => {
      const r = await deps.provider.exec(sandbox.ref, bundleOutArgv(WS, branch), {
        user: await guestUser(deps, sandbox),
        cwd: '/',
        stdoutFile: file,
        maxStdoutBytes: deps.settings.bundleMaxBytes,
        timeoutMs: 15 * 60_000,
      });
      if (r.truncated) {
        throw new Error(`the sandbox's commits are larger than ${Math.round(deps.settings.bundleMaxBytes / 1048576)} MB (HB_BUNDLE_MAX_MB)`);
      }
      if (r.exitCode !== 0) throw new Error(`git bundle in the sandbox exited with ${r.exitCode}: ${r.stderr.trim().slice(-300)}`);
      return deps.git.fetchBundle(repo, file, `refs/heads/${branch}`, `${hostbridgeRefPrefix(worktree.id)}head`);
    });
  }
  const outcome = await deps.git.pushRef(repo, REMOTE, from, branch);
  if (!outcome.ok) return err(errors.pushRejected(outcome.rejected, outcome.message));
  const after = await syncRemotes(deps, project, worktree, sandbox, false);
  return ok({ branch, sha: outcome.sha, git: after.git });
}

/** Status, fetch and push for isolated worktrees, from the UI (the user) or the agent (MCP). */
export function isolatedGitUseCases(deps: CoreDeps, gate: DecisionGate = new DecisionGate()) {
  const engine = createRunEngine(deps);
  const now = engine.now;
  const queues = new Map<string, Promise<unknown>>();

  /** One git operation per worktree at a time. */
  function serial<T>(worktreeId: string, fn: () => Promise<T>): Promise<T> {
    const previous = queues.get(worktreeId) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    const tail = next.catch(() => {});
    queues.set(worktreeId, tail);
    void tail.then(() => {
      if (queues.get(worktreeId) === tail) queues.delete(worktreeId);
    });
    return next;
  }

  async function load(worktreeId: string, projectId?: string) {
    const worktree = await deps.worktrees.get(worktreeId);
    if (!worktree || (projectId && worktree.projectId !== projectId)) return err(errors.worktreeNotFound(worktreeId));
    if (worktree.mode !== 'isolated') {
      return err(errors.wrongMode(worktreeId, 'Only isolated worktrees have their own clone; a mounted worktree uses the host folder and its git directly'));
    }
    if (worktree.state !== 'ready') return err(errors.worktreeBusy(worktreeId, worktree.state));
    const project = await deps.projects.get(worktree.projectId);
    if (!project) return err(errors.projectNotFound(worktree.projectId));
    const sandbox = await deps.sandboxes.getByWorktree(worktreeId);
    if (!sandbox) return err(errors.worktreeNotFound(worktreeId));
    if ((await deps.provider.status(sandbox.ref).catch(() => 'unknown')) !== 'running') {
      return err(errors.sandboxNotRunning(sandbox.ref.name));
    }
    return ok({ project, worktree, sandbox });
  }

  /** An audit row for a git action, like a host command from palette `hostbridge`. */
  async function auditRun(project: Project, worktree: Worktree, commandId: 'git_fetch' | 'git_push', argv: string[], agent: boolean) {
    const run: CommandRun = {
      id: deps.ids.next('run'),
      projectId: project.id,
      worktreeId: worktree.id,
      branch: worktree.branch,
      commandId,
      paletteId: 'hostbridge',
      paletteVersion: '1',
      args: {},
      argv,
      cwd: project.hostPath,
      decision: agent ? 'pending' : 'user',
      status: 'awaiting-approval',
      exitCode: null,
      stdout: '',
      stderr: '',
      truncated: false,
      error: null,
      startedAt: now(),
      finishedAt: null,
      durationMs: null,
    };
    await deps.runs.save(run);
    return run;
  }

  /** Runs `fn` as the audited, started run; records how it ended. */
  async function audited<T>(run: CommandRun, describe: (value: T) => string, fn: () => Promise<Result<T, DomainError>>) {
    const started = deps.clock.now().getTime();
    const running: CommandRun = { ...run, status: 'running', startedAt: now() };
    await deps.runs.save(running);
    deps.events.publish({ type: 'CommandRunStarted', at: running.startedAt, projectId: run.projectId, runId: run.id, commandId: run.commandId });
    let result: Result<T, DomainError>;
    try {
      result = await fn();
    } catch (e) {
      result = err(toDomainError(run.commandId, e));
    }
    const durationMs = deps.clock.now().getTime() - started;
    await engine.finishRun(running, {
      status: 'finished',
      exitCode: result.ok ? 0 : 1,
      stdout: result.ok ? describe(result.value) : '',
      stderr: result.ok ? '' : result.error.message,
      finishedAt: now(),
      durationMs,
    });
    return result;
  }

  async function fetch(worktreeId: string, agent: AgentContext | null): Promise<Result<FetchResult, DomainError>> {
    const loaded = await load(worktreeId, agent?.projectId);
    if (!loaded.ok) return loaded;
    const { project, worktree, sandbox } = loaded.value;
    const run = { ...(await auditRun(project, worktree, 'git_fetch', ['git', 'fetch', REMOTE, '--prune'], agent !== null)), decision: agent ? ('auto' as const) : ('user' as const) };
    return serial(worktreeId, () =>
      audited(
        run,
        (r: FetchResult) => `${r.updatedRefs} remote-tracking ref(s) updated in the sandbox${r.warning ? `\n${r.warning}` : ''}`,
        async () => ok(await syncRemotes(deps, project, worktree, sandbox, true)),
      ),
    );
  }

  async function push(worktreeId: string, agent: AgentContext | null): Promise<Result<PushResult, DomainError>> {
    const loaded = await load(worktreeId, agent?.projectId);
    if (!loaded.ok) return loaded;
    const { project, worktree, sandbox } = loaded.value;
    const branch = worktree.branch ?? '';
    let run = await auditRun(project, worktree, 'git_push', ['git', 'push', REMOTE, `${branch}:${branch}`], agent !== null);
    if (agent) {
      const approved = await engine.askUser(gate, run, `Push ${branch} from the isolated sandbox to ${REMOTE} (with your git credentials, never forced)`);
      if (!approved.ok) return approved;
      run = approved.value;
    }
    return serial(worktreeId, () =>
      audited(run, (r: PushResult) => `pushed ${r.sha.slice(0, 12)} to ${REMOTE}/${r.branch}`, () => pushBranch(deps, project, worktree, sandbox)),
    );
  }

  return {
    /** Refreshes the stored git state of an isolated sandbox (UI *Refresh*). */
    async refreshSandboxGit(worktreeId: string): Promise<Result<SandboxGit | null, DomainError>> {
      const loaded = await load(worktreeId);
      if (!loaded.ok) return loaded;
      const { project, worktree, sandbox } = loaded.value;
      try {
        await serial(worktreeId, () => readStatus(deps, project, worktree, sandbox));
      } catch (e) {
        return err(toDomainError('git.status', e));
      }
      return ok((await deps.sandboxes.getByWorktree(worktreeId))?.git ?? null);
    },
    /** The user's *Fetch* button. */
    fetchIntoSandbox: (worktreeId: string) => fetch(worktreeId, null),
    /** The user's *Push* button: no approval, the user started it. */
    pushFromSandbox: (worktreeId: string) => push(worktreeId, null),
    /** MCP `git_fetch`: runs without asking. */
    agentGitFetch: (ctx: AgentContext) => fetch(ctx.worktreeId, ctx),
    /** MCP `git_push`: waits for the user's approval. */
    agentGitPush: (ctx: AgentContext) => push(ctx.worktreeId, ctx),
  };
}

/** For the delete dialog: what exists only in the sandbox. Throws when it cannot be read. */
export async function inspectSandbox(deps: CoreDeps, project: Project, worktree: Worktree, sandbox: Sandbox) {
  const status = await readStatus(deps, project, worktree, sandbox);
  return {
    uncommitted: status.uncommitted,
    untracked: status.untracked,
    unpushed: status.unpushed,
    merged: status.merged,
    upstream: status.upstream && worktree.branch ? { remote: REMOTE, branch: worktree.branch } : null,
  };
}
