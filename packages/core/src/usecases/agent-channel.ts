import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { LineProcess } from '../ports/process-runner';
import { installGuestArgv, relayArgv } from '../sandbox/bootstrap';
import type { AgentContext } from './commands';
import type { CoreDeps } from './deps';
import { sandboxOf } from './shared';

export interface AgentTarget extends AgentContext {
  sandboxName: string;
}

export function agentChannelUseCases(deps: CoreDeps) {
  return {
    /** Worktrees whose sandbox is ready, isolated and bootstrapped: they get a relay. */
    async listAgentTargets(): Promise<AgentTarget[]> {
      const targets: AgentTarget[] = [];
      for (const wt of await deps.worktrees.listByState(['ready'])) {
        const sandbox = await sandboxOf(deps, wt);
        if (sandbox?.isolation?.ok && sandbox.guestUser) {
          targets.push({ projectId: wt.projectId, worktreeId: wt.id, sandboxName: sandbox.ref.name });
        }
      }
      return targets;
    },

    /**
     * Starts the relay inside the worktree's sandbox. Everything that arrives on
     * this channel acts for exactly this project and worktree.
     */
    async openAgentChannel(worktreeId: string): Promise<Result<LineProcess, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      if (wt.state !== 'ready') return err(errors.worktreeBusy(worktreeId, wt.state));
      const sandbox = await sandboxOf(deps, wt);
      if (!sandbox?.isolation?.ok || !sandbox.guestUser) return err(errors.worktreeNotFound(worktreeId));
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
