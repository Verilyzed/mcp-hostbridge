import type { ApprovalRequest, CommandRun } from '../domain/audit';
import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import { WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { decide, type EffectiveCommand, type PolicyDecision } from '../policy/command-policy';
import { HOST_COMMANDS_OFF, hostCommandsAllowed } from '../sandbox/workspace';
import type { CoreDeps } from './deps';
import { paramsJsonSchema, resolveCommands } from './effective-commands';
import { loadInstalled } from './palette-sources';
import { valuesForParams } from './project-values';
import { BackgroundRegistry, type BackgroundStarted, backgroundRunUseCases } from './background-runs';
import { type AgentContext, createRunEngine, DecisionGate, type RunResult, tail } from './run-engine';

export type { AgentContext, RunResult } from './run-engine';


export interface CommandInfo {
  id: string;
  description: string;
  kind: 'run' | 'background';
  /** Background commands: keys send_command_input accepts. */
  input: Record<string, string>;
  paletteId: string;
  paletteVersion: string;
  approval: EffectiveCommand['spec']['approval'];
  policy: PolicyDecision;
  exec: string[];
  inputSchema: Record<string, unknown>;
}


/** `gate` is shared with every use case that waits for an approval (host feature tools too). */
export function commandUseCases(
  deps: CoreDeps,
  gate: DecisionGate = new DecisionGate(),
  background: Pick<ReturnType<typeof backgroundRunUseCases>, 'startBackground' | 'readRunningOutput'> = backgroundRunUseCases(deps, new BackgroundRegistry()),
) {
  const engine = createRunEngine(deps);
  const now = engine.now;

  async function loadCommands(projectId: string) {
    const project = await deps.projects.get(projectId);
    if (!project) return null;
    return { project, ...(await resolveCommands(deps, project)) };
  }

  const info = (c: EffectiveCommand, values: Record<string, string[]> = {}): CommandInfo => ({
    id: c.spec.id,
    description: c.spec.description,
    kind: c.spec.kind,
    input: c.spec.input ?? {},
    paletteId: c.paletteId,
    paletteVersion: c.paletteVersion,
    approval: c.spec.approval,
    policy: decide(c, deps.settings.host),
    exec: c.spec.exec,
    inputSchema: paramsJsonSchema(c.spec, values),
  });

  async function run(
    ctx: AgentContext,
    commandId: string,
    args: Record<string, unknown>,
    by: 'agent' | 'user',
  ): Promise<Result<RunResult | BackgroundStarted, DomainError>> {
    const loaded = await loadCommands(ctx.projectId);
    if (!loaded) return err(errors.projectNotFound(ctx.projectId));
    const worktree = await deps.worktrees.get(ctx.worktreeId);
    if (!worktree || worktree.projectId !== ctx.projectId) return err(errors.worktreeNotFound(ctx.worktreeId));
    const root = hostCommandsAllowed(worktree) ? worktree.hostPath : null;
    if (!root) return err(errors.commandNotAllowed(commandId, HOST_COMMANDS_OFF));
    const cmd = loaded.commands.find((c) => c.spec.id === commandId);
    if (!cmd) return err(errors.commandNotAllowed(commandId, 'no such command in this project'));

    const base = engine.newRun(ctx, worktree, cmd, args);
    const policy = decide(cmd, deps.settings.host);
    if (policy.decision === 'deny') {
      await engine.finishRun(base, { decision: 'policy-deny', status: 'denied', error: policy.reason, finishedAt: now() });
      return err(errors.commandNotAllowed(commandId, policy.reason));
    }

    const prepared = await engine.prepare(base, cmd, root);
    if (!prepared.ok) return prepared;
    let started = prepared.value.run;
    if (by === 'user') started = { ...started, decision: 'user' };
    else if (policy.decision === 'ask') {
      const approved = await engine.askUser(gate, started, [cmd.spec.description, ...prepared.value.notes].join('\n'));
      if (!approved.ok) return approved;
      started = approved.value;
    } else started = { ...started, decision: 'auto' };

    return cmd.spec.kind === 'background' ? background.startBackground(started, cmd) : engine.execute(started, cmd);
  }

  return {
    /** For the UI: every command of the project with its policy decision. */
    async listProjectCommands(projectId: string): Promise<Result<{ commands: CommandInfo[]; problems: string[] }, DomainError>> {
      const loaded = await loadCommands(projectId);
      if (!loaded) return err(errors.projectNotFound(projectId));
      return ok({ commands: loaded.commands.map((c) => info(c)), problems: loaded.problems });
    },

    /** For the agent: only commands that are not denied; none in isolated worktrees. */
    async listAgentCommands(ctx: AgentContext): Promise<CommandInfo[]> {
      const worktree = await deps.worktrees.get(ctx.worktreeId);
      if (!worktree || !hostCommandsAllowed(worktree)) return [];
      const loaded = await loadCommands(ctx.projectId);
      const root = worktree.hostPath ?? '';
      const list: CommandInfo[] = [];
      for (const c of loaded?.commands ?? []) {
        // Values read from the project become the tool's enum, so the agent sees the exact choices.
        const item = info(c, await valuesForParams(deps, c.spec.params, root));
        if (item.policy.decision !== 'deny') list.push(item);
      }
      return list;
    },

    /** One line per installed palette that has one, for the MCP instructions (host commands: mounted worktrees only). */
    async agentHints(ctx: AgentContext): Promise<string[]> {
      const worktree = await deps.worktrees.get(ctx.worktreeId);
      const project = await deps.projects.get(ctx.projectId);
      if (!worktree || !project || !hostCommandsAllowed(worktree)) return [];
      const hints: string[] = [];
      for (const ref of project.config.palettes) {
        const palette = await loadInstalled(deps, ref);
        if (palette.ok && palette.value.agentHint) hints.push(palette.value.agentHint);
      }
      return hints;
    },

    /** From the agent: approval as the command's policy says. */
    runCommand: (ctx: AgentContext, commandId: string, args: Record<string, unknown>) => run(ctx, commandId, args, 'agent'),

    /** From the user (the Run button): no approval, the user started it. Still audited, still refused when denied. */
    async runCommandAsUser(worktreeId: string, commandId: string, args: Record<string, unknown>) {
      const worktree = await deps.worktrees.get(worktreeId);
      if (!worktree) return err(errors.worktreeNotFound(worktreeId));
      return run({ projectId: worktree.projectId, worktreeId }, commandId, args, 'user');
    },

    /** For the UI: a run's output (live while a background command runs), from an offset. */
    async runOutput(runId: string, offset: number, limit = 50_000) {
      const live = background.readRunningOutput(runId, offset, Math.min(limit, 100_000));
      if (live) return ok({ runId, text: live.text, offset: live.offset, total: live.total, running: true });
      const run = await deps.runs.get(runId);
      if (!run) return err(errors.runNotFound(runId));
      const all = run.stdout;
      const start = Math.max(0, Math.min(offset, all.length));
      return ok({ runId, text: all.slice(start, start + Math.min(limit, 100_000)), offset: start, total: all.length, running: false });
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
      // A background command still running: its live output (stdout and stderr together).
      const live = background.readRunningOutput(runId, offset, Math.min(limit, 100_000));
      if (live) return ok({ runId, text: live.text, offset: live.offset, total: live.total, status: 'running', exitCode: null });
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
      const worktree = await deps.worktrees.get(ctx.worktreeId);
      const { project, problems } = loaded;
      const isolated = !worktree || !hostCommandsAllowed(worktree);
      const workspace = worktree?.guestPath ?? WORKSPACE_GUEST_PATH;
      const commands = isolated ? [] : loaded.commands;
      return ok({
        project: project.name,
        mode: worktree?.mode ?? 'mounted',
        workspace,
        ...(isolated ? { hostCommands: HOST_COMMANDS_OFF } : {}),
        hostFeatures:
          "This sandbox has no git or GitHub credentials. Use the host feature tools instead: git_fetch and git_push for this worktree's branch, pr_create / pr_view / pr_checks / pr_comment for its pull request. They run on the user's Mac with the user's login; some wait for approval.",
        stacks: project.stack.stacks,
        palettes: project.config.palettes,
        commands: commands.map((c) => ({ id: c.spec.id, policy: decide(c, deps.settings.host).decision })),
        commandTools: !isolated && project.config.mcp.commandTools,
        problems,
        howToChange:
          `Edit .hostbridge/project.json in ${workspace} to propose changes; they apply only after the user accepts them in HostBridge.`,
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
