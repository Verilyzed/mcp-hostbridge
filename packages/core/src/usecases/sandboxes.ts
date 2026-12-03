import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { Sandbox, SandboxStatus } from '../domain/sandbox';
import type { Worktree, WorktreeState } from '../domain/worktree';
import { WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { WorkspaceMode } from '../domain/worktree';
import type { BackgroundControl } from './worktrees';
import type { CoreDeps } from './deps';
import { runIsolationCheck } from './isolation';
import { publishSandboxChange, runSandboxSteps } from './provision-sandbox';
import { standaloneSandboxName, toDomainError, transition } from './shared';

/** A worktree as a sandbox lists it. */
export interface SandboxWorktree {
  id: string;
  branch: string | null;
  isDefault: boolean;
  state: WorktreeState;
  guestPath: string;
}

/** A sandbox with what the page needs: the machine's state and the worktrees in it. */
export interface SandboxView extends Sandbox {
  status: SandboxStatus;
  worktrees: SandboxWorktree[];
}

export type SandboxAction = 'stop' | 'delete' | 'verify';

/** What an action on a sandbox reaches in one of its worktrees. */
export interface ImpactWorktree {
  worktreeId: string;
  branch: string | null;
  state: WorktreeState;
  /** Host or background commands running (or waiting for approval) in it. */
  runningCommands: number;
  awaitingApproval: number;
}

export interface SandboxImpact {
  sandboxId: string;
  action: SandboxAction;
  sandboxName: string;
  /** Worktrees with activity first. */
  worktrees: ImpactWorktree[];
  /** `delete` only: why it cannot go ahead as things are. */
  blockedBy: string | null;
}

export interface CreateSandboxInput {
  mode?: unknown;
  keep?: unknown;
}

/**
 * Sandboxes as things of their own (see "Shared sandboxes" in docs/design.md):
 * made empty, started, stopped, checked and deleted without going through a
 * worktree. Stop always means the whole sandbox.
 */
export function sandboxUseCases(deps: CoreDeps, background: BackgroundControl) {
  const now = () => deps.clock.now().toISOString();

  async function view(sandbox: Sandbox): Promise<SandboxView> {
    const status = sandbox.state === 'creating' && !sandbox.ref.id ? 'missing' : await deps.provider.status(sandbox.ref).catch(() => 'unknown' as const);
    const worktrees = (await deps.worktrees.listBySandbox(sandbox.id))
      .map((w) => ({ id: w.id, branch: w.branch, isDefault: w.isDefault, state: w.state, guestPath: w.guestPath }))
      .sort((a, b) => (a.branch ?? '').localeCompare(b.branch ?? ''));
    return { ...sandbox, status, worktrees };
  }

  async function find(projectId: string, sandboxId: string): Promise<Sandbox | null> {
    const sandbox = await deps.sandboxes.get(sandboxId);
    return sandbox && sandbox.projectId === projectId ? sandbox : null;
  }

  /** Worktrees that are `ready` in a sandbox lose it when it fails the probe; they are taken out of service. */
  async function failWorktrees(sandboxId: string, message: string) {
    for (const wt of await deps.worktrees.listBySandbox(sandboxId)) {
      if (wt.state === 'ready') await transition(deps, wt, 'failed', message);
    }
  }

  async function activity(worktreeId: string) {
    const runs = (await deps.runs.listByStatus(['running', 'awaiting-approval'])).filter((r) => r.worktreeId === worktreeId);
    return { runningCommands: runs.length, awaitingApproval: runs.filter((r) => r.status === 'awaiting-approval').length };
  }

  /** Stops the machine of a sandbox and everything that runs for its worktrees. */
  async function stop(sandbox: Sandbox, worktrees: Worktree[]): Promise<Result<true, DomainError>> {
    for (const wt of worktrees) await background.stopWorktreeCommands(wt.id, 'stopped: the sandbox was stopped');
    try {
      if ((await deps.provider.status(sandbox.ref)) === 'running') await deps.provider.stop(sandbox.ref);
    } catch (e) {
      return err(toDomainError('sandbox.stop', e));
    }
    deps.events.publish({ type: 'SandboxStopped', at: now(), projectId: sandbox.projectId, worktreeId: worktrees[0]?.id ?? '', sandboxId: sandbox.id });
    publishSandboxChange(deps, sandbox.projectId, sandbox.id, 'stopped');
    return ok(true);
  }

  return {
    async listSandboxes(projectId: string): Promise<Result<SandboxView[], DomainError>> {
      if (!(await deps.projects.get(projectId))) return err(errors.projectNotFound(projectId));
      const all = await Promise.all((await deps.sandboxes.listByProject(projectId)).map(view));
      return ok(all.sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    },

    async getSandbox(projectId: string, sandboxId: string): Promise<Result<SandboxView, DomainError>> {
      const sandbox = await find(projectId, sandboxId);
      return sandbox ? ok(await view(sandbox)) : err(errors.sandboxNotFound(sandboxId));
    },

    /** Makes an empty sandbox in the background; it is `creating` until it is verified and bootstrapped. */
    async createSandbox(projectId: string, input: CreateSandboxInput = {}): Promise<Result<SandboxView, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const mode = WorkspaceMode.safeParse(input.mode ?? 'isolated');
      if (!mode.success) return err(errors.invalidArguments([{ path: 'mode', message: 'must be mounted or isolated' }]));
      if (mode.data !== 'isolated') {
        return err(errors.invalidArguments([{ path: 'mode', message: 'only isolated sandboxes can be made empty and shared for now' }]));
      }
      if (input.keep !== undefined && typeof input.keep !== 'boolean') return err(errors.invalidArguments([{ path: 'keep', message: 'must be true or false' }]));
      if (!deps.provider.capabilities().exclusiveMounts) return err(errors.providerNotIsolating(deps.provider.id));
      if (!(await deps.provider.detect())) return err(errors.providerUnavailable(deps.provider.id));

      const id = deps.ids.next('sbx');
      const sandbox: Sandbox = {
        id,
        projectId,
        mode: mode.data,
        // An empty sandbox exists to be used: it stays until someone deletes it.
        keep: input.keep ?? true,
        ref: { providerId: deps.provider.id, id: '', name: standaloneSandboxName(project, id) },
        guestUser: null,
        isolation: null,
        state: 'creating',
        lastError: null,
        customized: false,
        createdAt: now(),
      };
      await deps.sandboxes.save(sandbox);
      publishSandboxChange(deps, projectId, id, 'creating');
      deps.tasks.run(`create sandbox ${id}`, async () => {
        const current = await deps.sandboxes.get(id);
        if (!current) return;
        await runSandboxSteps(
          deps,
          project,
          {
            sandbox: current,
            id,
            mode: current.mode,
            keep: current.keep,
            name: current.ref.name,
            mounts: [],
            subject: { projectId, id: '', mode: current.mode, hostPath: null, gitCommonDir: null, guestPath: WORKSPACE_GUEST_PATH },
          },
          { before: () => {}, after: async () => {} },
        ).catch(() => {});
      });
      return ok(await view(sandbox));
    },

    /** Starts the machine and proves isolation again; a sandbox that fails the probe is stopped and its worktrees fail. */
    async startSandboxById(projectId: string, sandboxId: string): Promise<Result<SandboxView, DomainError>> {
      const sandbox = await find(projectId, sandboxId);
      if (!sandbox) return err(errors.sandboxNotFound(sandboxId));
      if (sandbox.state !== 'ready') return err(errors.sandboxBusy(sandboxId, `The sandbox is ${sandbox.state === 'creating' ? 'still being made' : `failed: ${sandbox.lastError ?? 'unknown error'}`}`));
      const worktrees = await deps.worktrees.listBySandbox(sandboxId);
      try {
        if ((await deps.provider.status(sandbox.ref)) !== 'running') await deps.provider.start(sandbox.ref);
        const report = await runIsolationCheck(
          deps,
          worktrees[0] ?? { projectId, id: '', mode: sandbox.mode, hostPath: null, gitCommonDir: null, guestPath: WORKSPACE_GUEST_PATH },
          sandbox,
        );
        if (!report.ok) {
          await deps.provider.stop(sandbox.ref).catch(() => {});
          const error = errors.isolationViolated(report);
          await failWorktrees(sandboxId, error.message);
          return err(error);
        }
      } catch (e) {
        return err(toDomainError('sandbox.start', e));
      }
      publishSandboxChange(deps, projectId, sandboxId, 'started');
      // The supervisor reconnects each worktree's agent link on this event.
      for (const wt of worktrees) {
        deps.events.publish({ type: 'WorktreeStateChanged', at: now(), projectId, worktreeId: wt.id, from: wt.state, to: wt.state, error: null });
      }
      return ok(await view((await deps.sandboxes.get(sandboxId)) ?? sandbox));
    },

    async stopSandboxById(projectId: string, sandboxId: string): Promise<Result<SandboxView, DomainError>> {
      const sandbox = await find(projectId, sandboxId);
      if (!sandbox) return err(errors.sandboxNotFound(sandboxId));
      const stopped = await stop(sandbox, await deps.worktrees.listBySandbox(sandboxId));
      return stopped.ok ? ok(await view(sandbox)) : stopped;
    },

    /** Runs the isolation probe now; a failed probe stops the sandbox and takes its worktrees out of service. */
    async verifySandbox(projectId: string, sandboxId: string): Promise<Result<SandboxView, DomainError>> {
      const sandbox = await find(projectId, sandboxId);
      if (!sandbox) return err(errors.sandboxNotFound(sandboxId));
      if (sandbox.state !== 'ready') return err(errors.sandboxBusy(sandboxId, 'The sandbox is not ready'));
      const worktrees = await deps.worktrees.listBySandbox(sandboxId);
      if ((await deps.provider.status(sandbox.ref)) !== 'running') return err(errors.sandboxNotRunning(sandbox.ref.name));
      try {
        const report = await runIsolationCheck(
          deps,
          worktrees[0] ?? { projectId, id: '', mode: sandbox.mode, hostPath: null, gitCommonDir: null, guestPath: WORKSPACE_GUEST_PATH },
          sandbox,
        );
        if (!report.ok) {
          await stop(sandbox, worktrees);
          const error = errors.isolationViolated(report);
          await failWorktrees(sandboxId, error.message);
          return err(error);
        }
      } catch (e) {
        return err(toDomainError('sandbox.verify', e));
      }
      publishSandboxChange(deps, projectId, sandboxId, 'updated');
      return ok(await view((await deps.sandboxes.get(sandboxId)) ?? sandbox));
    },

    /** What an action would reach, as it is right now; the confirmation dialog shows it and asks again if it grew. */
    async sandboxImpact(projectId: string, sandboxId: string, rawAction: unknown): Promise<Result<SandboxImpact, DomainError>> {
      const sandbox = await find(projectId, sandboxId);
      if (!sandbox) return err(errors.sandboxNotFound(sandboxId));
      if (rawAction !== 'stop' && rawAction !== 'delete' && rawAction !== 'verify') {
        return err(errors.invalidArguments([{ path: 'action', message: 'must be stop, delete or verify' }]));
      }
      const worktrees: ImpactWorktree[] = [];
      for (const wt of await deps.worktrees.listBySandbox(sandboxId)) {
        worktrees.push({ worktreeId: wt.id, branch: wt.branch, state: wt.state, ...(await activity(wt.id)) });
      }
      worktrees.sort((a, b) => b.runningCommands - a.runningCommands || (a.branch ?? '').localeCompare(b.branch ?? ''));
      const blockedBy =
        rawAction === 'delete' && worktrees.length > 0
          ? `Delete its ${worktrees.length === 1 ? 'worktree' : `${worktrees.length} worktrees`} first (each is checked for unpushed work); a sandbox with worktrees stays.`
          : null;
      return ok({ sandboxId, action: rawAction, sandboxName: sandbox.ref.name, worktrees, blockedBy });
    },

    /**
     * Removes a sandbox without worktrees (its machine too). One with worktrees
     * stays: each worktree is deleted on its own, with its own checks for unpushed work.
     */
    async deleteSandbox(projectId: string, sandboxId: string): Promise<Result<{ sandboxId: string }, DomainError>> {
      const sandbox = await find(projectId, sandboxId);
      if (!sandbox) return err(errors.sandboxNotFound(sandboxId));
      const worktrees = await deps.worktrees.listBySandbox(sandboxId);
      if (worktrees.length > 0) {
        return err(errors.sandboxInUse(sandboxId, `Worktrees still live in this sandbox (${worktrees.map((w) => w.branch ?? 'main folder').join(', ')}); delete them first`));
      }
      if (sandbox.state === 'creating' && sandbox.ref.id) return err(errors.sandboxBusy(sandboxId, 'The sandbox is still being made'));
      try {
        if (sandbox.ref.id) await deps.provider.remove(sandbox.ref);
      } catch (e) {
        return err(toDomainError('sandbox.remove', e));
      }
      await deps.sandboxes.delete(sandboxId);
      publishSandboxChange(deps, projectId, sandboxId, 'removed');
      return ok({ sandboxId });
    },

    /**
     * How to open a shell in the sandbox as root, for the one-time manual setup. Marks
     * the sandbox *customized*: from then on it may differ from what HostBridge built.
     * Isolation is proven again on the next start or *Verify*.
     */
    async setupShell(projectId: string, sandboxId: string): Promise<Result<{ argv: string[]; customized: true }, DomainError>> {
      const sandbox = await find(projectId, sandboxId);
      if (!sandbox) return err(errors.sandboxNotFound(sandboxId));
      if (sandbox.state !== 'ready') return err(errors.sandboxBusy(sandboxId, 'The sandbox is not ready'));
      if (!deps.terminal) return err(errors.editorUnavailable(`${deps.provider.id} sandboxes cannot be opened in a terminal`));
      if ((await deps.provider.status(sandbox.ref).catch(() => 'unknown')) !== 'running') return err(errors.sandboxNotRunning(sandbox.ref.name));
      await deps.sandboxes.update(sandboxId, { customized: true });
      publishSandboxChange(deps, projectId, sandboxId, 'updated');
      return ok({ argv: deps.terminal.attachArgv(sandbox.ref, '/', ['bash', '-l'], 'root'), customized: true });
    },
  };
}
