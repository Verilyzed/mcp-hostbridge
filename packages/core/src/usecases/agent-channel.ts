import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { LineProcess } from '../ports/process-runner';
import { installGuestArgv, relayArgv } from '../sandbox/bootstrap';
import type { AgentContext } from './commands';
import type { CoreDeps } from './deps';
import { sandboxOf } from './shared';
import type { Sandbox } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';

/** A sandbox that gets a relay, and the worktrees whose agents talk through it. */
export interface AgentTarget {
  sandboxId: string;
  projectId: string;
  sandboxName: string;
  worktreeIds: string[];
}

/**
 * The relay is one per sandbox: its worktrees share it, and each connection says
 * where it works (its cwd), which picks the worktree it acts for. That claim comes
 * from inside the sandbox, which is one trust domain (see "Shared sandboxes" in
 * docs/design.md): the worst a lying agent gets is another worktree of its own sandbox.
 */
export function agentChannelUseCases(deps: CoreDeps) {
  /** The ready worktrees of a sandbox that is isolated and bootstrapped. */
  async function readyWorktrees(sandbox: Sandbox) {
    if (!sandbox.isolation?.ok || !sandbox.guestUser) return [];
    return (await deps.worktrees.listBySandbox(sandbox.id)).filter((w) => w.state === 'ready');
  }

  return {
    /** Sandboxes with a ready worktree, isolated and bootstrapped: they get a relay. */
    async listAgentTargets(): Promise<AgentTarget[]> {
      const bySandbox = new Map<string, AgentTarget>();
      for (const wt of await deps.worktrees.listByState(['ready'])) {
        const sandbox = await sandboxOf(deps, wt);
        if (!sandbox?.isolation?.ok || !sandbox.guestUser) continue;
        const target = bySandbox.get(sandbox.id) ?? { sandboxId: sandbox.id, projectId: wt.projectId, sandboxName: sandbox.ref.name, worktreeIds: [] };
        target.worktreeIds.push(wt.id);
        bySandbox.set(sandbox.id, target);
      }
      return [...bySandbox.values()];
    },

    /**
     * Which worktree of the sandbox an agent works for: the one whose folder holds
     * `cwd`. Without a usable cwd only a sandbox with a single worktree answers
     * (`anyOf`: any worktree will do, for what is the same for the whole project).
     */
    async resolveAgentWorktree(sandboxId: string, cwd: string | null, anyOf = false): Promise<AgentContext | null> {
      const sandbox = await deps.sandboxes.get(sandboxId);
      if (!sandbox) return null;
      const worktrees = await readyWorktrees(sandbox);
      const inside = (w: Worktree) => cwd !== null && (cwd === w.guestPath || cwd.startsWith(`${w.guestPath}/`));
      const match = worktrees.filter(inside).sort((a, b) => b.guestPath.length - a.guestPath.length)[0];
      const pick = match ?? (worktrees.length === 1 || (anyOf && worktrees.length > 0) ? worktrees[0] : undefined);
      return pick ? { projectId: pick.projectId, worktreeId: pick.id } : null;
    },

    /** Starts the relay inside a sandbox; what arrives on it acts for the worktree its cwd names. */
    async openAgentChannel(sandboxId: string): Promise<Result<LineProcess, DomainError>> {
      const sandbox = await deps.sandboxes.get(sandboxId);
      if (!sandbox) return err(errors.worktreeNotFound(sandboxId));
      const ready = await readyWorktrees(sandbox);
      if (ready.length === 0 || !sandbox.guestUser) return err(errors.worktreeNotFound(sandboxId));
      if ((await deps.provider.status(sandbox.ref)) !== 'running') return err(errors.sandboxNotRunning(sandbox.ref.name));
      if (deps.settings.guestAgent !== null) {
        // Keep the guest agent and its wrappers current (sandboxes made by older versions).
        const installed = await deps.provider
          .exec(sandbox.ref, installGuestArgv(), { user: 'root', cwd: '/', stdin: deps.settings.guestAgent, timeoutMs: 60_000 })
          .catch((e: unknown) => ({ exitCode: -1, stdout: '', stderr: e instanceof Error ? e.message : String(e) }));
        if (installed.exitCode !== 0) {
          return err(errors.sandboxStepFailed('guest agent install', installed.stderr.trim().split('\n').at(-1) ?? ''));
        }
      }
      try {
        return ok(deps.provider.spawn(sandbox.ref, relayArgv(), { user: sandbox.guestUser }));
      } catch (e) {
        return err(errors.sandboxStepFailed('relay', e instanceof Error ? e.message : String(e)));
      }
    },
  };
}
