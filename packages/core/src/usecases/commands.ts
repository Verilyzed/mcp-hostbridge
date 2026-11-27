import type { ApprovalRequest, CommandRun } from '../domain/audit';
import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import { WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { decide, type EffectiveCommand, type PolicyDecision } from '../policy/command-policy';
import type { CoreDeps } from './deps';
import { paramsJsonSchema, resolveCommands } from './effective-commands';
import { type AgentContext, createRunEngine, DecisionGate, type RunResult, tail } from './run-engine';

export type { AgentContext, RunResult } from './run-engine';


export interface CommandInfo {
  id: string;
  description: string;
  paletteId: string;
  paletteVersion: string;
  approval: EffectiveCommand['spec']['approval'];
  policy: PolicyDecision;
  exec: string[];
  inputSchema: Record<string, unknown>;
}


export function commandUseCases(deps: CoreDeps) {
  const gate = new DecisionGate();
  const engine = createRunEngine(deps);
  const now = engine.now;

  async function loadCommands(projectId: string) {
    const project = await deps.projects.get(projectId);
    if (!project) return null;
    return { project, ...(await resolveCommands(deps, project)) };
  }

  const info = (c: EffectiveCommand): CommandInfo => ({
    id: c.spec.id,
    description: c.spec.description,
    paletteId: c.paletteId,
    paletteVersion: c.paletteVersion,
    approval: c.spec.approval,
    policy: decide(c, deps.settings.host),
    exec: c.spec.exec,
    inputSchema: paramsJsonSchema(c.spec),
  });

  return {
    /** For the UI: every command of the project with its policy decision. */
    async listProjectCommands(projectId: string): Promise<Result<{ commands: CommandInfo[]; problems: string[] }, DomainError>> {
      const loaded = await loadCommands(projectId);
      if (!loaded) return err(errors.projectNotFound(projectId));
      return ok({ commands: loaded.commands.map(info), problems: loaded.problems });
    },

    /** For the agent: only commands that are not denied. */
    async listAgentCommands(ctx: AgentContext): Promise<CommandInfo[]> {
      const loaded = await loadCommands(ctx.projectId);
      return (loaded?.commands ?? []).map(info).filter((c) => c.policy.decision !== 'deny');
    },

    async runCommand(
      ctx: AgentContext,
      commandId: string,
      args: Record<string, unknown>,
    ): Promise<Result<RunResult, DomainError>> {
      const loaded = await loadCommands(ctx.projectId);
      if (!loaded) return err(errors.projectNotFound(ctx.projectId));
      const worktree = await deps.worktrees.get(ctx.worktreeId);
      if (!worktree || worktree.projectId !== ctx.projectId) return err(errors.worktreeNotFound(ctx.worktreeId));
      const cmd = loaded.commands.find((c) => c.spec.id === commandId);
      if (!cmd) return err(errors.commandNotAllowed(commandId, 'no such command in this project'));

      const base = engine.newRun(ctx, worktree, cmd, args);
      const policy = decide(cmd, deps.settings.host);
      if (policy.decision === 'deny') {
        await engine.finishRun(base, { decision: 'policy-deny', status: 'denied', error: policy.reason, finishedAt: now() });
        return err(errors.commandNotAllowed(commandId, policy.reason));
      }

      const prepared = await engine.prepare(base, cmd, worktree.hostPath);
      if (!prepared.ok) return prepared;
      let run = prepared.value;
      const { argv, cwd } = run;

      if (policy.decision === 'ask') {
        const approval: ApprovalRequest = {
          id: deps.ids.next('apr'),
          runId: run.id,
          projectId: ctx.projectId,
          worktreeId: ctx.worktreeId,
          commandId,
          description: cmd.spec.description,
          argv,
          cwd,
          status: 'pending',
          reason: null,
          createdAt: now(),
          expiresAt: new Date(deps.clock.now().getTime() + deps.settings.approvalTimeoutMs).toISOString(),
          decidedAt: null,
        };
        await deps.approvals.save(approval);
        deps.events.publish({ type: 'ApprovalRequested', at: approval.createdAt, projectId: ctx.projectId, approval });
        const status = await gate.wait(approval.id, deps.settings.approvalTimeoutMs, deps.timers);
        const decided = (await deps.approvals.get(approval.id)) ?? approval;
        if (status === 'expired') {
          const expired = { ...decided, status: 'expired' as const, decidedAt: now() };
          await deps.approvals.save(expired);
          deps.events.publish({ type: 'ApprovalDecided', at: now(), projectId: ctx.projectId, approval: expired });
        }
        if (status !== 'approved') {
          await engine.finishRun(run, { decision: status, status: 'denied', error: decided.reason, finishedAt: now() });
          return err(errors.approvalDenied(approval.id, status, decided.reason));
        }
        run = { ...run, decision: 'approved' };
      } else run = { ...run, decision: 'auto' };

      return engine.execute(run, cmd);
    },

    async getCommandLog(
      ctx: AgentContext,
      runId: string,
      stream: 'stdout' | 'stderr',
      offset: number,
      limit: number,
    ): Promise<Result<{ runId: string; text: string; offset: number; total: number; status: string; exitCode: number | null }, DomainError>> {
      const run = await deps.runs.get(runId);
      if (!run || run.projectId !== ctx.projectId) return err(errors.runNotFound(runId));
      const all = run[stream];
      const start = Math.max(0, Math.min(offset, all.length));
      return ok({
        runId,
        text: all.slice(start, start + Math.min(limit, 100_000)),
        offset: start,
        total: all.length,
        status: run.status,
        exitCode: run.exitCode,
      });
    },

    async decideApproval(approvalId: string, approve: boolean, reason: string | null): Promise<Result<ApprovalRequest, DomainError>> {
      const request = await deps.approvals.get(approvalId);
      if (!request || request.status !== 'pending') return err(errors.approvalNotFound(approvalId));
      const decided: ApprovalRequest = {
        ...request,
        status: approve ? 'approved' : 'denied',
        reason: reason?.slice(0, 500) || null,
        decidedAt: now(),
      };
      await deps.approvals.save(decided);
      deps.events.publish({ type: 'ApprovalDecided', at: decided.decidedAt as string, projectId: request.projectId, approval: decided });
      if (!gate.settle(approvalId, decided.status as 'approved' | 'denied')) {
        // Nobody waits any more (daemon restarted): the request is stale.
        await deps.approvals.save({ ...decided, status: 'expired' });
      }
      return ok(decided);
    },

    listPendingApprovals: () => deps.approvals.listPending(),

    async listRuns(projectId: string, limit = 100): Promise<CommandRun[]> {
      return (await deps.runs.listByProject(projectId, Math.min(limit, 500))).map((r) => ({
        ...r,
        stdout: tail(r.stdout, 2000),
        stderr: tail(r.stderr, 2000),
      }));
    },

    /** Non-secret settings the agent may read. */
    async agentProjectConfig(ctx: AgentContext) {
      const loaded = await loadCommands(ctx.projectId);
      if (!loaded) return err(errors.projectNotFound(ctx.projectId));
      const { project, commands, problems } = loaded;
      return ok({
        project: project.name,
        mode: project.mode,
        workspace: WORKSPACE_GUEST_PATH,
        stacks: project.stack.stacks,
        palettes: project.config.palettes,
        commands: commands.map((c) => ({ id: c.spec.id, policy: decide(c, deps.settings.host).decision })),
        commandTools: project.config.mcp.commandTools,
        problems,
        howToChange:
          'Edit .hostbridge/project.json in /workspace to propose changes; they apply only after the user accepts them in HostBridge.',
      });
    },

    /** On daemon start: approvals nobody waits for any more are expired, their runs denied. */
    async expireStale(): Promise<number> {
      const pending = await deps.approvals.listPending();
      for (const a of pending) await deps.approvals.save({ ...a, status: 'expired', decidedAt: now() });
      for (const run of await deps.runs.listByStatus(['awaiting-approval', 'running'])) {
        await deps.runs.save({
          ...run,
          status: run.status === 'running' ? 'failed' : 'denied',
          decision: run.status === 'running' ? run.decision : 'expired',
          error: 'Interrupted by a daemon restart',
          finishedAt: now(),
        });
      }
      return pending.length;
    },
  };
}
