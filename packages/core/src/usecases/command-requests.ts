import {
  assessRisks,
  type CommandRequest,
  CommandRequestDecision,
  CommandRequestInput,
} from '../domain/command-request';
import { errors, type DomainError } from '../domain/errors';
import { type CommandSpec, expandExec, parseCommandSpec } from '../domain/palette';
import { PROJECT_COMMANDS } from '../domain/project-config';
import { err, ok, type Result } from '../domain/result';
import type { EffectiveCommand } from '../policy/command-policy';
import type { AgentContext, RunResult } from './commands';
import type { CoreDeps } from './deps';
import { resolveCommands } from './effective-commands';
import { projectConfigUseCases } from './project-config';
import { HOST_COMMANDS_OFF, hostCommandsAllowed } from '../sandbox/workspace';
import { createRunEngine, DecisionGate } from './run-engine';

/** Requests one sandbox may make per hour. */
export const MAX_REQUESTS_PER_HOUR = 10;
/** Pseudo palette id of commands run once from a request. */
export const REQUESTED_COMMAND = 'request';

export interface RequestOutcome {
  requestId: string;
  decision: 'once' | 'always';
  /** The command that ran, as approved (the user may have edited it). */
  command: CommandSpec;
  edited: boolean;
  /** `always`: the command is now a project command; call it with run_command next time. */
  savedAsProjectCommand: boolean;
  result: RunResult;
}

const issuesOf = (e: { issues: { path: PropertyKey[]; message: string }[] }) =>
  e.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message }));

const sameSpec = (a: CommandSpec, b: CommandSpec) =>
  JSON.stringify({ ...a, approval: undefined }) === JSON.stringify({ ...b, approval: undefined });

/**
 * Command requests (design: *Command requests*): the agent proposes a host
 * command no palette provides; nothing runs until the user approves it once,
 * always (it becomes a project command) or denies it.
 */
export function commandRequestUseCases(deps: CoreDeps) {
  const gate = new DecisionGate();
  const engine = createRunEngine(deps);
  const config = projectConfigUseCases(deps);
  const now = engine.now;

  const asEffective = (spec: CommandSpec): EffectiveCommand => ({
    spec,
    paletteId: REQUESTED_COMMAND,
    paletteVersion: '-',
    disabled: false,
    requiresOs: null,
  });

  async function expire(request: CommandRequest): Promise<CommandRequest> {
    const expired: CommandRequest = { ...request, status: 'expired', decidedAt: now() };
    await deps.requests.save(expired);
    deps.events.publish({ type: 'CommandRequestDecided', at: now(), projectId: request.projectId, request: expired });
    return expired;
  }

  return {
    /** From the agent; blocks until the user decides or the request expires. */
    async requestCommand(ctx: AgentContext, input: unknown): Promise<Result<RequestOutcome, DomainError>> {
      const parsed = CommandRequestInput.safeParse(input);
      if (!parsed.success) return err(errors.invalidArguments(issuesOf(parsed.error)));
      const { reason, args, ...proposal } = parsed.data;

      const project = await deps.projects.get(ctx.projectId);
      if (!project) return err(errors.projectNotFound(ctx.projectId));
      const worktree = await deps.worktrees.get(ctx.worktreeId);
      if (!worktree || worktree.projectId !== ctx.projectId) return err(errors.worktreeNotFound(ctx.worktreeId));
      const root = hostCommandsAllowed(worktree) ? worktree.hostPath : null;
      if (!root) return err(errors.commandNotAllowed(proposal.id, HOST_COMMANDS_OFF));

      const checked = parseCommandSpec({ ...proposal, approval: 'ask' });
      if (!checked.ok) return err(errors.invalidArguments(checked.issues));
      const spec = checked.spec;
      const { commands } = await resolveCommands(deps, project);
      if (commands.some((c) => c.spec.id === spec.id)) {
        return err(errors.invalidArguments([{ path: 'id', message: `${spec.id} already exists in this project; use run_command` }]));
      }

      if ((await deps.requests.listPending()).some((r) => r.worktreeId === ctx.worktreeId)) {
        return err(errors.requestLimit('Another command request from this sandbox is still waiting for the user'));
      }
      const hourAgo = new Date(deps.clock.now().getTime() - 3_600_000).toISOString();
      if ((await deps.requests.countSince(ctx.worktreeId, hourAgo)) >= MAX_REQUESTS_PER_HOUR) {
        return err(errors.requestLimit(`At most ${MAX_REQUESTS_PER_HOUR} command requests per hour; ask the user directly`));
      }

      const bound = await engine.bind(root, asEffective(spec), args);
      if (!bound.ok) return bound;

      const request: CommandRequest = {
        id: deps.ids.next('req'),
        projectId: ctx.projectId,
        worktreeId: ctx.worktreeId,
        proposed: spec,
        approved: null,
        reason,
        args,
        preview: expandExec(spec.exec, bound.value.values),
        risks: assessRisks(spec),
        status: 'pending',
        decisionNote: null,
        runId: null,
        createdAt: now(),
        expiresAt: new Date(deps.clock.now().getTime() + deps.settings.approvalTimeoutMs).toISOString(),
        decidedAt: null,
      };
      await deps.requests.save(request);
      deps.events.publish({ type: 'CommandRequested', at: request.createdAt, projectId: ctx.projectId, request });

      const outcome = await gate.wait(request.id, deps.settings.approvalTimeoutMs, deps.timers);
      let decided = (await deps.requests.get(request.id)) ?? request;
      if (outcome === 'expired') decided = await expire(decided);
      if (outcome !== 'approved' || !decided.approved) {
        return err(errors.approvalDenied(request.id, outcome === 'expired' ? 'expired' : 'denied', decided.decisionNote));
      }

      const always = decided.status === 'approved-always';
      let cmd = asEffective(decided.approved);
      if (always) {
        // Run what the project now has (overrides included).
        const fresh = await deps.projects.get(ctx.projectId);
        const saved = fresh && (await resolveCommands(deps, fresh)).commands.find((c) => c.spec.id === decided.approved?.id);
        if (saved) cmd = saved;
      }
      const run = { ...engine.newRun(ctx, worktree, cmd, args), decision: 'approved' as const };
      const prepared = await engine.prepare(run, cmd, root);
      if (!prepared.ok) {
        const detail = prepared.error.message;
        return err(
          errors.invalidArguments([
            {
              path: 'args',
              message: `The user changed the command before approving and your arguments no longer fit (${detail}). Approved command: ${JSON.stringify(decided.approved)}`,
            },
          ]),
        );
      }
      await deps.requests.save({ ...decided, runId: run.id });
      const result = await engine.execute(prepared.value.run, cmd);
      if (!result.ok) return result;
      return ok({
        requestId: request.id,
        decision: always ? 'always' : 'once',
        command: decided.approved,
        edited: !sameSpec(decided.approved, spec),
        savedAsProjectCommand: always,
        result: result.value,
      });
    },

    /** From the user: deny, run once, or run and keep as a project command. */
    async decideCommandRequest(requestId: string, input: unknown): Promise<Result<CommandRequest, DomainError>> {
      const parsed = CommandRequestDecision.safeParse(input);
      if (!parsed.success) return err(errors.invalidArguments(issuesOf(parsed.error)));
      const request = await deps.requests.get(requestId);
      if (!request || request.status !== 'pending') return err(errors.requestNotFound(requestId));
      if (!gate.isWaiting(requestId)) {
        // Nobody waits any more (daemon restarted, or the agent gave up).
        await expire(request);
        return err(errors.requestNotFound(requestId));
      }
      const d = parsed.data;
      let decided: CommandRequest;
      if (d.decision === 'deny') {
        decided = { ...request, status: 'denied', decisionNote: d.reason?.trim().slice(0, 500) || null, decidedAt: now() };
      } else {
        const raw = (d.spec ?? request.proposed) as Record<string, unknown>;
        const checked = parseCommandSpec({ ...raw, approval: d.decision === 'always' ? (d.approval ?? 'ask') : 'ask' });
        if (!checked.ok) return err(errors.invalidArguments(checked.issues));
        const spec = checked.spec;
        if (d.decision === 'always') {
          const project = await deps.projects.get(request.projectId);
          if (!project) return err(errors.projectNotFound(request.projectId));
          const clash = (await resolveCommands(deps, project)).commands.find(
            (c) => c.spec.id === spec.id && c.paletteId !== PROJECT_COMMANDS,
          );
          if (clash) {
            return err(errors.invalidArguments([{ path: 'id', message: `Palette ${clash.paletteId} already has a command ${spec.id}; rename it` }]));
          }
          const saved = await config.saveProjectCommand(request.projectId, spec);
          if (!saved.ok) return saved;
        }
        decided = {
          ...request,
          status: d.decision === 'always' ? 'approved-always' : 'approved-once',
          approved: spec,
          decidedAt: now(),
        };
      }
      await deps.requests.save(decided);
      deps.events.publish({ type: 'CommandRequestDecided', at: now(), projectId: request.projectId, request: decided });
      gate.settle(requestId, decided.status === 'denied' ? 'denied' : 'approved');
      return ok(decided);
    },

    listPendingRequests: () => deps.requests.listPending(),

    listRequests: (projectId: string, limit = 50) => deps.requests.listByProject(projectId, Math.min(limit, 200)),

    /** On daemon start: requests nobody waits for any more are expired. */
    async expireStaleRequests(): Promise<number> {
      const pending = await deps.requests.listPending();
      for (const r of pending) await deps.requests.save({ ...r, status: 'expired', decidedAt: now() });
      return pending.length;
    },
  };
}
