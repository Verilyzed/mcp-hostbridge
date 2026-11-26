import type { ApprovalRequest, CommandRun } from '../domain/audit';
import { errors, type DomainError } from '../domain/errors';
import { expandExec, valueProblem } from '../domain/palette';
import { err, ok, type Result } from '../domain/result';
import { WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { decide, type EffectiveCommand, type PolicyDecision } from '../policy/command-policy';
import type { CoreDeps } from './deps';
import { paramsJsonSchema, resolveCommands } from './effective-commands';

/** Who is calling: bound by the channel the call arrived on, never claimed by the agent. */
export interface AgentContext {
  projectId: string;
  worktreeId: string;
}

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

export interface RunResult {
  runId: string;
  exitCode: number;
  timedOut: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  /** Output was cut for the reply; the full log is available via get_command_log. */
  truncated: boolean;
}

const MAX_STORED = 1024 * 1024;
const REPLY_STDOUT = 30_000;
const REPLY_STDERR = 10_000;
const BASE_ENV = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR'];

const tail = (s: string, n: number) => (s.length > n ? s.slice(s.length - n) : s);

/** Resolves approval waits; lives as long as the daemon. */
class ApprovalGate {
  readonly #waiting = new Map<string, (status: 'approved' | 'denied' | 'expired') => void>();
  wait(id: string, ms: number, timers: CoreDeps['timers']): Promise<'approved' | 'denied' | 'expired'> {
    return new Promise((resolve) => {
      const cancel = timers.after(ms, () => this.settle(id, 'expired'));
      this.#waiting.set(id, (status) => {
        cancel();
        resolve(status);
      });
    });
  }
  settle(id: string, status: 'approved' | 'denied' | 'expired'): boolean {
    const resolve = this.#waiting.get(id);
    if (!resolve) return false;
    this.#waiting.delete(id);
    resolve(status);
    return true;
  }
}

export function commandUseCases(deps: CoreDeps) {
  const gate = new ApprovalGate();
  const now = () => deps.clock.now().toISOString();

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

  /** Binds and validates arguments, resolving path params inside the project root. */
  async function bind(
    root: string,
    cmd: EffectiveCommand,
    args: Record<string, unknown>,
  ): Promise<Result<Record<string, string>, DomainError>> {
    const issues: { path: string; message: string }[] = [];
    const values: Record<string, string> = {};
    for (const key of Object.keys(args)) {
      if (!(key in cmd.spec.params)) issues.push({ path: key, message: 'unknown argument' });
    }
    for (const [name, spec] of Object.entries(cmd.spec.params)) {
      const value = args[name] ?? spec.default;
      if (value === undefined) {
        issues.push({ path: name, message: 'is required' });
        continue;
      }
      const problem = valueProblem(spec, value);
      if (problem) {
        issues.push({ path: name, message: problem });
        continue;
      }
      if (spec.type === 'path') {
        const raw = String(value);
        const rel =
          raw === WORKSPACE_GUEST_PATH ? '.' : raw.startsWith(`${WORKSPACE_GUEST_PATH}/`) ? raw.slice(WORKSPACE_GUEST_PATH.length + 1) : raw;
        if (rel.startsWith('/')) {
          issues.push({ path: name, message: 'must be relative to the project or under /workspace' });
          continue;
        }
        const resolved = await deps.folders.resolveInside(root, rel);
        if (!resolved) {
          issues.push({ path: name, message: 'does not exist inside the project (symlinks may not leave it)' });
          continue;
        }
        values[name] = resolved;
      } else values[name] = String(value);
    }
    return issues.length ? err(errors.invalidArguments(issues)) : ok(values);
  }

  async function finishRun(run: CommandRun, patch: Partial<CommandRun>): Promise<CommandRun> {
    const done = { ...run, ...patch };
    await deps.runs.save(done);
    deps.events.publish({
      type: 'CommandRunFinished',
      at: done.finishedAt ?? now(),
      projectId: done.projectId,
      runId: done.id,
      commandId: done.commandId,
      status: done.status,
      exitCode: done.exitCode,
    });
    return done;
  }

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

      const root = worktree.hostPath;
      const base: CommandRun = {
        id: deps.ids.next('run'),
        projectId: ctx.projectId,
        worktreeId: ctx.worktreeId,
        branch: worktree.branch,
        commandId,
        paletteId: cmd.paletteId,
        paletteVersion: cmd.paletteVersion,
        args,
        argv: [],
        cwd: root,
        decision: 'pending',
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

      const policy = decide(cmd, deps.settings.host);
      if (policy.decision === 'deny') {
        await finishRun(base, { decision: 'policy-deny', status: 'denied', error: policy.reason, finishedAt: now() });
        return err(errors.commandNotAllowed(commandId, policy.reason));
      }

      const bound = await bind(root, cmd, args);
      if (!bound.ok) return bound;
      const argv = expandExec(cmd.spec.exec, bound.value);
      let cwd = root;
      if (cmd.spec.cwd) {
        const resolved = await deps.folders.resolveInside(root, cmd.spec.cwd);
        if (!resolved) return err(errors.commandNotAllowed(commandId, `its cwd ${cmd.spec.cwd} is not inside the project`));
        cwd = resolved;
      }
      let run: CommandRun = { ...base, argv, cwd };
      await deps.runs.save(run);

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
          await finishRun(run, { decision: status, status: 'denied', error: decided.reason, finishedAt: now() });
          return err(errors.approvalDenied(approval.id, status, decided.reason));
        }
        run = { ...run, decision: 'approved' };
      } else run = { ...run, decision: 'auto' };

      run = { ...run, status: 'running', startedAt: now() };
      await deps.runs.save(run);
      deps.events.publish({ type: 'CommandRunStarted', at: run.startedAt, projectId: ctx.projectId, runId: run.id, commandId });

      const env: Record<string, string> = { PATH: deps.settings.host.path };
      for (const name of [...BASE_ENV, ...cmd.spec.env]) {
        const value = deps.settings.host.env[name];
        if (value !== undefined) env[name] = value;
      }
      const started = deps.clock.now().getTime();
      try {
        const r = await deps.runner.run(argv, {
          cwd,
          env,
          timeoutMs: cmd.spec.timeoutSec * 1000,
          maxOutputBytes: MAX_STORED,
        });
        const durationMs = deps.clock.now().getTime() - started;
        await finishRun(run, {
          status: r.exitCode === 127 && /ENOENT/.test(r.stderr) ? 'failed' : 'finished',
          exitCode: r.exitCode,
          stdout: r.stdout,
          stderr: r.stderr,
          truncated: r.truncated,
          error: r.timedOut ? `timed out after ${cmd.spec.timeoutSec}s` : null,
          finishedAt: now(),
          durationMs,
        });
        return ok({
          runId: run.id,
          exitCode: r.exitCode,
          timedOut: r.timedOut,
          durationMs,
          stdout: tail(r.stdout, REPLY_STDOUT),
          stderr: tail(r.stderr, REPLY_STDERR),
          truncated: r.truncated || r.stdout.length > REPLY_STDOUT || r.stderr.length > REPLY_STDERR,
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        await finishRun(run, { status: 'failed', error: message, finishedAt: now() });
        return err(errors.sandboxStepFailed('run', message));
      }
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
