import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import { type Sandbox, WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { guestPathFor, hasOwnClone, SHARED_REPO_PATH } from '../sandbox/workspace';
import { unlinkWorktreeArgv } from '../sandbox/guest-git';
import { claudeLaunchArgv } from '../sandbox/bootstrap';
import type { WorktreeView } from '../domain/views';
import type { Project } from '../domain/project';
import { BaseBranch, branchNameProblem, branchSlug, WorkspaceMode, type Worktree } from '../domain/worktree';
import type { BranchList, WorktreeInspection } from '../ports/git';
import type { CoreDeps } from './deps';
import { runIsolationCheck } from './isolation';
import { hostbridgeRefPrefix } from '../features/git/isolated-git';
import { workspaceGit } from '../features/git/workspace-git';
import { publishSandboxChange } from './provision-sandbox';
import { provisionWorktree } from './provision-worktree';
import { releaseSandbox, sandboxName, sandboxOf, toDomainError, transition } from './shared';

export interface DeletePreview {
  worktreeId: string;
  branch: string;
  inspection: WorktreeInspection;
  /**
   * Git could not check the worktree (the inspection above is then empty, not
   * clean). Deleting needs `discardChanges`, as nothing can be promised.
   */
  inspectionError: string | null;
  /** Commands still running or waiting for approval in this worktree. */
  activeRuns: number;
  /** Suggested defaults for the delete dialog. */
  suggest: { deleteBranch: boolean; deleteRemoteBranch: boolean };
}

/** One branch name, as known locally and on remotes. */
export interface BranchSuggestion {
  name: string;
  local: boolean;
  /** Remotes with a branch of this name, origin first. */
  remotes: string[];
  /** Some git worktree (the main folder included) has it checked out: it can be a base, not a new worktree. */
  checkedOut: boolean;
}

export interface BranchOverview {
  defaultBranch: string | null;
  /** What a new branch starts from when none is given; null: the default branch. */
  newBranchBase: BaseBranch | null;
  branches: BranchSuggestion[];
}

const MAX_SUGGESTIONS = 1000;
const NOTHING_TO_LOSE: WorktreeInspection = {
  uncommitted: [],
  untracked: [],
  unpushed: 0,
  merged: false,
  upstream: null,
  head: null,
  ahead: 0,
  behind: 0,
  sandboxOnly: null,
};
/** New branches start from this branch when the repository has it (git-flow style). */
export const NEW_BRANCH_BASE = 'develop';

/** Local `develop`, else `origin/develop` (else any remote's), else null for the default branch. */
export function defaultBase(known: BranchList): BaseBranch | null {
  if (known.local.includes(NEW_BRANCH_BASE)) return { remote: null, branch: NEW_BRANCH_BASE };
  const remote = known.remote.filter((r) => r.branch === NEW_BRANCH_BASE);
  const pick = remote.find((r) => r.remote === 'origin') ?? remote[0];
  return pick ? { remote: pick.remote, branch: NEW_BRANCH_BASE } : null;
}

export interface DeleteOptions {
  deleteBranch: boolean;
  deleteRemoteBranch: boolean;
  /** The user saw the preview and accepts losing uncommitted work and unpushed commits. */
  discardChanges: boolean;
}

export interface WorktreeLookup {
  projectId: string;
  projectName: string;
  worktree: WorktreeView;
  sandboxStatus: 'running' | 'stopped' | 'missing' | 'unknown' | null;
  /** argv that opens Claude in the sandbox, for an editor terminal. */
  claudeArgv: string[] | null;
  /** Where the open folder is inside the sandbox. */
  guestCwd: string;
}

/** Folder for a branch worktree: `<parent>/<project>.worktrees/<branch-slug>`. */
export function worktreeFolder(projectPath: string, branch: string): string {
  const cut = projectPath.lastIndexOf('/');
  const parent = projectPath.slice(0, cut) || '/';
  const base = projectPath.slice(cut + 1);
  return `${parent === '/' ? '' : parent}/${base}.worktrees/${branchSlug(branch)}`;
}

/** What worktree use cases need from background commands: they stop with their worktree. */
export interface BackgroundControl {
  isRunning(runId: string): boolean;
  stopWorktreeCommands(worktreeId: string, reason: string): Promise<number>;
}

const NO_BACKGROUND: BackgroundControl = { isRunning: () => false, stopWorktreeCommands: async () => 0 };

export function worktreeUseCases(deps: CoreDeps, background: BackgroundControl = NO_BACKGROUND) {
  const now = () => deps.clock.now().toISOString();

  /** Runs that block a delete; background commands do not, they are stopped with the worktree. */
  async function activeRuns(worktreeId: string) {
    return (await deps.runs.listByStatus(['running', 'awaiting-approval'])).filter((r) => r.worktreeId === worktreeId && !background.isRunning(r.id)).length;
  }

  /** Another worktree lives in this one's sandbox. */
  async function sharesSandbox(wt: Worktree): Promise<boolean> {
    if (!wt.sandboxId) return false;
    return (await deps.worktrees.listBySandbox(wt.sandboxId)).some((w) => w.id !== wt.id);
  }

  /**
   * What deleting would lose. Mounted: the host folder's git. Isolated: the
   * sandbox's clone, which must be running to be checked. `error`: it could not
   * be checked, so nothing can be promised.
   */
  async function inspectForDelete(
    project: Project,
    wt: Worktree,
  ): Promise<{ inspection: WorktreeInspection | null; error: string | null; registered: boolean }> {
    const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
    if (wt.mode === 'isolated') {
      const sandbox = await sandboxOf(deps, wt);
      const status = sandbox ? await deps.provider.status(sandbox.ref).catch(() => 'unknown' as const) : 'missing';
      if (!sandbox || status === 'missing') return { inspection: null, error: null, registered: false };
      if (status !== 'running') {
        return { inspection: null, error: 'the sandbox is stopped; start it to check for work that exists only there', registered: false };
      }
      try {
        const inspection = await workspaceGit(deps, { project, worktree: wt, sandbox }).inspect();
        // The sandbox stays for the others: what it holds besides this worktree is not lost.
        const sharing = await sharesSandbox(wt);
        return { inspection: sharing ? { ...inspection, sandboxOnly: null } : inspection, error: null, registered: false };
      } catch (e) {
        return { inspection: null, error: message(e), registered: false };
      }
    }
    const repo = await deps.git.repoInfo(project.hostPath);
    const registered = (await deps.git.worktreeList(project.hostPath)).some((w) => w.path === wt.hostPath);
    // Not registered any more (half-deleted): nothing local to lose.
    if (!registered || !wt.hostPath || !wt.branch) return { inspection: null, error: null, registered };
    try {
      return { inspection: await deps.git.inspect(wt.hostPath, wt.branch, repo?.defaultBranch ?? null), error: null, registered };
    } catch (e) {
      return { inspection: null, error: message(e), registered };
    }
  }

  /** argv that opens Claude in the sandbox at `guestCwd`, when it can be opened. */
  async function claudeTerminal(wt: Worktree, guestCwd: string) {
    const sandbox = await sandboxOf(deps, wt);
    const status = sandbox ? await deps.provider.status(sandbox.ref).catch(() => 'unknown' as const) : null;
    const claudeArgv =
      sandbox && deps.terminal && wt.state === 'ready'
        ? deps.terminal.attachArgv(sandbox.ref, guestCwd, claudeLaunchArgv(), sandbox.guestUser ?? undefined)
        : null;
    return { sandbox, status, claudeArgv };
  }

  return {
    /**
     * One click: a sandbox for a branch (new or existing). Mounted: a git worktree
     * on the host, shared at /workspace. Isolated: the sandbox's own clone, no host folder.
     */
    async createWorktree(
      projectId: string,
      rawBranch: unknown,
      rawBase?: unknown,
      rawMode?: unknown,
      /** Join this sandbox instead of making a new one (isolated worktrees only, for now). */
      rawSandboxId?: unknown,
      /** A new sandbox: keep it when its last worktree is deleted. */
      rawKeep?: unknown,
    ): Promise<Result<Worktree, DomainError>> {
      const branch = typeof rawBranch === 'string' ? rawBranch.trim() : '';
      const problem = branchNameProblem(branch);
      if (problem) return err(errors.invalidArguments([{ path: 'branch', message: problem }]));
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const repo = await deps.git.repoInfo(project.hostPath);
      if (!repo || repo.topLevel !== project.hostPath) return err(errors.notAGitRepository(project.hostPath));
      const parsedMode = rawMode === undefined || rawMode === null ? null : WorkspaceMode.safeParse(rawMode);
      if (parsedMode && !parsedMode.success) return err(errors.invalidArguments([{ path: 'mode', message: 'must be mounted or isolated' }]));
      let sandbox: Sandbox | null = null;
      if (rawKeep !== undefined && rawKeep !== null && typeof rawKeep !== 'boolean') {
        return err(errors.invalidArguments([{ path: 'keep', message: 'must be true or false' }]));
      }
      if (rawKeep === true && rawSandboxId !== undefined && rawSandboxId !== null) {
        return err(errors.invalidArguments([{ path: 'keep', message: 'applies to a new sandbox; change it on the sandbox' }]));
      }
      if (rawSandboxId !== undefined && rawSandboxId !== null) {
        sandbox = typeof rawSandboxId === 'string' ? await deps.sandboxes.get(rawSandboxId) : null;
        if (!sandbox || sandbox.projectId !== projectId) {
          return err(errors.invalidArguments([{ path: 'sandboxId', message: 'no such sandbox in this project' }]));
        }
        if (sandbox.state !== 'ready') {
          return err(errors.sandboxBusy(sandbox.id, `The sandbox is ${sandbox.state === 'creating' ? 'still being made' : 'failed'}; wait for it or choose another`));
        }
        if (parsedMode?.data && parsedMode.data !== sandbox.mode) {
          return err(errors.invalidArguments([{ path: 'mode', message: `the sandbox is ${sandbox.mode}; a worktree takes its sandbox's mode` }]));
        }
        if (sandbox.mode !== 'isolated') {
          return err(errors.invalidArguments([{ path: 'sandboxId', message: 'mounted sandboxes cannot be shared yet' }]));
        }
      }
      const mode = sandbox?.mode ?? parsedMode?.data ?? project.defaultMode;
      const existing = await deps.worktrees.listByProject(projectId);
      const clash = existing.find((w) => w.branch === branch);
      if (clash) return err(errors.invalidArguments([{ path: 'branch', message: `a worktree for ${branch} already exists` }]));
      const guestPath = guestPathFor(mode, branch);
      if (sandbox && existing.some((w) => w.sandboxId === sandbox?.id && w.guestPath === guestPath)) {
        return err(errors.invalidArguments([{ path: 'branch', message: `${guestPath} is already taken in this sandbox; use another branch name` }]));
      }
      // Git allows a branch in one host folder only; an isolated clone is not a host folder.
      const checkedOut = mode === 'mounted' && (await deps.git.worktreeList(project.hostPath)).find((w) => w.branch === branch);
      if (checkedOut) {
        return err(errors.invalidArguments([{ path: 'branch', message: `${branch} is already checked out in ${checkedOut.path}` }]));
      }
      if (!deps.provider.capabilities().exclusiveMounts) return err(errors.providerNotIsolating(deps.provider.id));

      // What a new branch starts from: the given base, else develop if the repo has it, else the default branch.
      // An existing branch (local or remote) is checked out as it is.
      const known = await deps.git.listBranches(project.hostPath);
      const isNew = !known.local.includes(branch) && !known.remote.some((r) => r.branch === branch);
      let baseBranch: BaseBranch | null = isNew ? defaultBase(known) : null;
      if (rawBase !== undefined && rawBase !== null) {
        const parsed = BaseBranch.safeParse(rawBase);
        if (!parsed.success) return err(errors.invalidArguments([{ path: 'base', message: 'must be { remote: string | null, branch: string }' }]));
        if (!isNew) {
          return err(
            errors.invalidArguments([{ path: 'base', message: `${branch} already exists and is checked out as it is; a base only applies to a new branch` }]),
          );
        }
        const b = parsed.data;
        const exists = b.remote ? known.remote.some((r) => r.remote === b.remote && r.branch === b.branch) : known.local.includes(b.branch);
        if (!exists) {
          return err(errors.invalidArguments([{ path: 'base', message: `no branch ${b.remote ? `${b.remote}/` : ''}${b.branch} in this repository` }]));
        }
        baseBranch = b;
      }

      const worktree: Worktree = {
        id: deps.ids.next('wt'),
        projectId,
        branch,
        isDefault: false,
        mode,
        hostPath: mode === 'mounted' ? worktreeFolder(project.hostPath, branch) : null,
        gitCommonDir: mode === 'mounted' ? repo.commonDir : null,
        baseBranch,
        sandboxId: sandbox?.id ?? null,
        guestPath,
        git: null,
        state: 'creating',
        completedSteps: [],
        lastError: null,
        updatedAt: now(),
      };
      if (rawKeep === true) {
        // The sandbox is made now (empty, its machine comes with provisioning) so that it can be marked to stay.
        const keepId = deps.ids.next('sbx');
        await deps.sandboxes.save({
          id: keepId,
          projectId,
          mode,
          keep: true,
          ref: { providerId: deps.provider.id, id: '', name: sandboxName(project, worktree) },
          guestUser: null,
          isolation: null,
          state: 'creating',
          lastError: null,
          customized: false,
          createdAt: worktree.updatedAt,
        });
        worktree.sandboxId = keepId;
      }
      await deps.worktrees.save(worktree);
      deps.events.publish({
        type: 'WorktreeStateChanged',
        at: worktree.updatedAt,
        projectId,
        worktreeId: worktree.id,
        from: null,
        to: 'creating',
        error: null,
      });
      if (sandbox) {
        deps.events.publish({ type: 'WorktreeJoinedSandbox', at: worktree.updatedAt, projectId, worktreeId: worktree.id, sandboxId: sandbox.id });
      }
      const provision = provisionWorktree(deps);
      deps.tasks.run(`provision ${worktree.id}`, async () => {
        await provision(worktree.id);
      });
      return ok(worktree);
    },

    /**
     * Branches for the *new worktree* form: names to check out (not `checkedOut`)
     * and bases for a new branch (any). Local first, then remote-only, by name.
     */
    async branchSuggestions(projectId: string): Promise<Result<BranchOverview, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const [branches, worktrees, repo] = await Promise.all([
        deps.git.listBranches(project.hostPath),
        deps.git.worktreeList(project.hostPath),
        deps.git.repoInfo(project.hostPath),
      ]);
      const checkedOut = new Set(worktrees.map((w) => w.branch).filter((b): b is string => b !== null));
      const byName = new Map<string, BranchSuggestion>();
      const entry = (name: string) => {
        let e = byName.get(name);
        if (!e) {
          e = { name, local: false, remotes: [], checkedOut: checkedOut.has(name) };
          byName.set(name, e);
        }
        return e;
      };
      for (const name of branches.local) entry(name).local = true;
      for (const r of branches.remote) entry(r.branch).remotes.push(r.remote);
      for (const e of byName.values()) e.remotes.sort((a, b) => Number(b === 'origin') - Number(a === 'origin') || a.localeCompare(b));
      const list = [...byName.values()]
        .filter((b) => !branchNameProblem(b.name))
        .sort((a, b) => Number(b.local) - Number(a.local) || a.name.localeCompare(b.name));
      return ok({ defaultBranch: repo?.defaultBranch ?? null, newBranchBase: defaultBase(branches), branches: list.slice(0, MAX_SUGGESTIONS) });
    },

    /** What deleting would lose; shown before the user confirms. */
    async previewWorktreeDeletion(worktreeId: string): Promise<Result<DeletePreview, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      if (wt.isDefault || !wt.branch) return err(errors.worktreeInUse(worktreeId, "The project's main folder is removed with the project"));
      const project = await deps.projects.get(wt.projectId);
      if (!project) return err(errors.projectNotFound(wt.projectId));
      const checked = await inspectForDelete(project, wt);
      const inspection = checked.inspection ?? NOTHING_TO_LOSE;
      const inspectionError = checked.error;
      return ok({
        worktreeId,
        branch: wt.branch,
        inspection,
        inspectionError,
        activeRuns: await activeRuns(worktreeId),
        // Nothing is lost when every commit is also on another branch or a remote.
        // An isolated worktree has no host branch to delete; its branch lives in the sandbox and on the remote.
        suggest: {
          deleteBranch: wt.mode === 'mounted' && !inspectionError && inspection.unpushed === 0,
          // Isolated: "merged" is the sandbox's own claim, so it never pre-ticks deleting the remote branch.
          deleteRemoteBranch: wt.mode === 'mounted' && inspection.merged && inspection.upstream !== null,
        },
      });
    },

    /**
     * Stops and removes the sandbox (its agent link closes with it), removes the
     * git worktree and folder, optionally the local and remote branch. The audit
     * log keeps the worktree's runs. Idempotent: a failed delete can be repeated.
     */
    async deleteWorktree(worktreeId: string, opts: DeleteOptions): Promise<Result<{ worktreeId: string }, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      if (wt.isDefault || !wt.branch) return err(errors.worktreeInUse(worktreeId, "The project's main folder is removed with the project"));
      if (wt.state === 'creating' || wt.state === 'deleting') return err(errors.worktreeBusy(worktreeId, wt.state));
      if ((await activeRuns(worktreeId)) > 0) {
        return err(errors.worktreeInUse(worktreeId, 'A host command from this worktree is still running or waiting for approval'));
      }
      const project = await deps.projects.get(wt.projectId);
      if (!project) return err(errors.projectNotFound(wt.projectId));
      const { inspection, error: inspectionError, registered } = await inspectForDelete(project, wt);
      if (inspectionError && !opts.discardChanges) return err(errors.worktreeDirty(worktreeId, `a state that could not be checked (${inspectionError})`));
      if (inspection) {
        const losing: string[] = [];
        if (inspection.uncommitted.length) losing.push(`${inspection.uncommitted.length} uncommitted change(s)`);
        if (inspection.untracked.length) losing.push(`${inspection.untracked.length} untracked file(s)`);
        if (wt.mode === 'isolated') {
          // The sandbox is the only copy of everything in it.
          if (inspection.unpushed > 0) losing.push(`${inspection.unpushed} commit(s) that exist only in the sandbox`);
          if (inspection.sandboxOnly?.commits) losing.push(`${inspection.sandboxOnly.commits} commit(s) on other branches in the sandbox`);
          if (inspection.sandboxOnly?.stashes) losing.push(`${inspection.sandboxOnly.stashes} stash(es) in the sandbox`);
        } else if (opts.deleteBranch && inspection.unpushed > 0) losing.push(`${inspection.unpushed} commit(s) that exist only on this branch`);
        if (losing.length && !opts.discardChanges) return err(errors.worktreeDirty(worktreeId, losing.join(', ')));
      }

      await background.stopWorktreeCommands(worktreeId, 'stopped: the worktree was deleted');
      const deleting = await transition(deps, wt, 'deleting');
      let step = 'workspace.unlink';
      try {
        if (wt.mode === 'isolated' && !hasOwnClone(wt) && (await sharesSandbox(wt))) {
          // The sandbox stays for the others: take this worktree's folder out of its clone.
          step = 'workspace.unlink';
          const sandbox = await sandboxOf(deps, wt);
          if (sandbox && (await deps.provider.status(sandbox.ref)) === 'running') {
            const user = sandbox.guestUser ?? undefined;
            const r = await deps.provider.exec(sandbox.ref, unlinkWorktreeArgv(SHARED_REPO_PATH, wt.guestPath, WORKSPACE_GUEST_PATH), { cwd: '/', timeoutMs: 60_000, ...(user ? { user } : {}) });
            if (r.exitCode !== 0) throw new Error(`removing ${wt.guestPath} exited with ${r.exitCode}: ${r.stderr.trim().slice(-200)}`);
          }
        }
        step = 'sandbox.remove';
        await releaseSandbox(deps, wt);
        step = 'git.worktree-remove';
        if (registered && wt.hostPath) await deps.git.worktreeRemove(project.hostPath, wt.hostPath, { force: opts.discardChanges });
        if (wt.mode === 'mounted') await deps.git.worktreePrune(project.hostPath);
        else await deps.git.deleteRefs(project.hostPath, hostbridgeRefPrefix(wt.id));
        if (wt.mode === 'mounted' && opts.deleteBranch && (await deps.git.branchExists(project.hostPath, wt.branch))) {
          step = 'git.branch-delete';
          // git's own -d asks "merged into the main folder's HEAD", which a fresh
          // branch often is not. What matters is losing commits: check that again
          // now (the sandbox is gone, nothing can add any), then delete with -D.
          if (!opts.discardChanges) {
            const onlyHere = await deps.git.commitsOnlyOn(project.hostPath, wt.branch);
            if (onlyHere > 0) {
              throw new Error(`${onlyHere} commit(s) exist only on ${wt.branch}; confirm discarding them to delete the branch`);
            }
          }
          await deps.git.deleteBranch(project.hostPath, wt.branch, { force: true });
        }
        if (opts.deleteRemoteBranch && inspection?.upstream) {
          step = 'git.remote-branch-delete';
          await deps.git.deleteRemoteBranch(project.hostPath, inspection.upstream.remote, inspection.upstream.branch);
        }
        await deps.worktrees.delete(wt.id);
        deps.events.publish({ type: 'WorktreeRemoved', at: now(), projectId: wt.projectId, worktreeId, branch: wt.branch });
        return ok({ worktreeId });
      } catch (e) {
        const error = toDomainError(step, e);
        await transition(deps, deleting, 'failed', error.message);
        return err(error);
      }
    },

    /** Starts a stopped sandbox (e.g. from the editor) and proves isolation again before it is used. */
    async startSandbox(worktreeId: string): Promise<Result<WorktreeView, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      if (wt.state !== 'ready') return err(errors.worktreeBusy(worktreeId, wt.state));
      const sandbox = await sandboxOf(deps, wt);
      if (!sandbox) return err(errors.worktreeNotFound(worktreeId));
      try {
        if ((await deps.provider.status(sandbox.ref)) !== 'running') await deps.provider.start(sandbox.ref);
        const report = await runIsolationCheck(deps, wt, sandbox);
        if (!report.ok) {
          await deps.provider.stop(sandbox.ref).catch(() => {});
          // Every worktree in the sandbox is out of service with it.
          for (const other of await deps.worktrees.listBySandbox(sandbox.id)) {
            if (other.state === 'ready') await transition(deps, other, 'failed', errors.isolationViolated(report).message);
          }
          return err(errors.isolationViolated(report));
        }
      } catch (e) {
        return err(toDomainError('sandbox.start', e));
      }
      // A stopped->running sandbox gets its agent link from the supervisor's retry loop.
      deps.events.publish({
        type: 'WorktreeStateChanged',
        at: now(),
        projectId: wt.projectId,
        worktreeId,
        from: 'ready',
        to: 'ready',
        error: null,
      });
      // Show fresh git numbers for the worktree (best effort, in the background).
      const project = await deps.projects.get(wt.projectId);
      if (project && wt.branch) {
        const fresh = await sandboxOf(deps, wt);
        deps.tasks.run(`git state ${worktreeId}`, async () => {
          await workspaceGit(deps, { project, worktree: wt, sandbox: fresh }).state().catch(() => null);
        });
      }
      return ok({ ...wt, sandbox: await sandboxOf(deps, wt) });
    },

    /** Stops a sandbox to free resources; its agent link closes. Start brings both back. */
    async stopSandbox(worktreeId: string): Promise<Result<{ worktreeId: string }, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      if (wt.state !== 'ready') return err(errors.worktreeBusy(worktreeId, wt.state));
      const sandbox = await sandboxOf(deps, wt);
      if (!sandbox) return err(errors.worktreeNotFound(worktreeId));
      // Stop means the sandbox: what runs for any worktree in it ends.
      for (const other of await deps.worktrees.listBySandbox(sandbox.id)) await background.stopWorktreeCommands(other.id, 'stopped: the sandbox was stopped');
      try {
        if ((await deps.provider.status(sandbox.ref)) === 'running') await deps.provider.stop(sandbox.ref);
      } catch (e) {
        return err(toDomainError('sandbox.stop', e));
      }
      deps.events.publish({ type: 'SandboxStopped', at: now(), projectId: wt.projectId, worktreeId, sandboxId: sandbox.id });
      publishSandboxChange(deps, wt.projectId, sandbox.id, 'stopped');
      return ok({ worktreeId });
    },

    /** For editors: which worktree contains this folder, and how to open Claude in it. */
    async findWorktreeByPath(path: string): Promise<Result<WorktreeLookup, DomainError>> {
      const info = await deps.folders.inspect(path);
      if (!info.exists) return err(errors.folderNotFound(path));
      const real = info.realPath;
      let best: { wt: Worktree; depth: number } | null = null;
      for (const project of await deps.projects.list()) {
        for (const wt of await deps.worktrees.listByProject(project.id)) {
          const root = wt.hostPath;
          if (root && (real === root || real.startsWith(`${root}/`))) {
            if (!best || root.length > best.depth) best = { wt, depth: root.length };
          }
        }
      }
      if (!best) return err(errors.worktreeNotFound(path));
      const { wt } = best;
      const project = await deps.projects.get(wt.projectId);
      const guestCwd = WORKSPACE_GUEST_PATH + real.slice(best.depth);
      const { sandbox, status, claudeArgv } = await claudeTerminal(wt, guestCwd);
      return ok({
        projectId: wt.projectId,
        projectName: project?.name ?? '',
        worktree: { ...wt, sandbox },
        sandboxStatus: status,
        claudeArgv,
        guestCwd,
      });
    },

    /** The mode preselected for new worktrees of this project. */
    async setDefaultMode(projectId: string, rawMode: unknown): Promise<Result<{ defaultMode: Worktree['mode'] }, DomainError>> {
      const parsed = WorkspaceMode.safeParse(rawMode);
      if (!parsed.success) return err(errors.invalidArguments([{ path: 'mode', message: 'must be mounted or isolated' }]));
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      await deps.projects.save({ ...project, defaultMode: parsed.data });
      deps.events.publish({ type: 'ProjectConfigChanged', at: now(), projectId });
      return ok({ defaultMode: parsed.data });
    },

    /** For editors: how to open Claude in a worktree's sandbox (isolated worktrees have no folder to look up). */
    async worktreeTerminal(worktreeId: string): Promise<Result<WorktreeLookup, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      const project = await deps.projects.get(wt.projectId);
      const { sandbox, status, claudeArgv } = await claudeTerminal(wt, wt.guestPath);
      return ok({
        projectId: wt.projectId,
        projectName: project?.name ?? '',
        worktree: { ...wt, sandbox },
        sandboxStatus: status,
        claudeArgv,
        guestCwd: wt.guestPath,
      });
    },

    /**
     * Compares records with reality; reports orphans in both directions and
     * changes nothing (the user decides).
     */
    async reconcile(): Promise<{ kind: string; detail: string }[]> {
      const findings: { kind: string; detail: string }[] = [];
      const known = new Set<string>();
      for (const project of await deps.projects.list()) {
        const gitList = (await deps.git.repoInfo(project.hostPath)) ? await deps.git.worktreeList(project.hostPath) : [];
        for (const wt of await deps.worktrees.listByProject(project.id)) {
          const sandbox = await sandboxOf(deps, wt);
          if (sandbox) {
            known.add(sandbox.ref.id);
            if ((await deps.provider.status(sandbox.ref).catch(() => 'unknown')) === 'missing' && wt.state === 'ready') {
              findings.push({ kind: 'sandbox-missing', detail: `${project.name}: sandbox ${sandbox.ref.name} no longer exists; retry or delete the worktree` });
            }
          }
          if (wt.mode === 'mounted' && !wt.isDefault && wt.state === 'ready' && !gitList.some((g) => g.path === wt.hostPath)) {
            findings.push({ kind: 'worktree-missing', detail: `${project.name}: git no longer knows the worktree ${wt.hostPath}` });
          }
        }
        const prefix = `${worktreeFolder(project.hostPath, 'x').slice(0, -1)}`;
        for (const g of gitList) {
          if (g.path.startsWith(prefix) && !(await deps.worktrees.listByProject(project.id)).some((w) => w.hostPath === g.path)) {
            findings.push({ kind: 'worktree-orphan', detail: `${project.name}: git worktree ${g.path} has no HostBridge record` });
          }
        }
      }
      for (const ref of await deps.provider.list().catch(() => [])) {
        if (ref.name.startsWith('hb-') && !known.has(ref.id)) {
          findings.push({ kind: 'sandbox-orphan', detail: `Sandbox ${ref.name} exists in ${deps.provider.id} but HostBridge has no record of it` });
        }
      }
      return findings;
    },
  };
}
