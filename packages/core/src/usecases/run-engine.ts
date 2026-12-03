import type { ApprovalRequest, CommandRun } from '../domain/audit';
import { errors, type DomainError } from '../domain/errors';
import { expandExec, valueProblem } from '../domain/palette';
import { err, ok, type Result } from '../domain/result';
import { WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';
import type { EffectiveCommand } from '../policy/command-policy';
import type { CoreDeps } from './deps';
import { readProjectValues } from './project-values';

/** Who is calling: bound by the channel the call arrived on, never claimed by the agent. */
export interface AgentContext {
  projectId: string;
  worktreeId: string;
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

export const tail = (s: string, n: number) => (s.length > n ? s.slice(s.length - n) : s);

export type GateOutcome = 'approved' | 'denied' | 'expired';

/** Resolves waits for a user decision; lives as long as the daemon. */
export class DecisionGate {
  readonly #waiting = new Map<string, (status: GateOutcome) => void>();
  wait(id: string, ms: number, timers: CoreDeps['timers']): Promise<GateOutcome> {
    return new Promise((resolve) => {
      const cancel = timers.after(ms, () => this.settle(id, 'expired'));
      this.#waiting.set(id, (status) => {
        cancel();
        resolve(status);
      });
    });
  }
  settle(id: string, status: GateOutcome): boolean {
    const resolve = this.#waiting.get(id);
    if (!resolve) return false;
    this.#waiting.delete(id);
    resolve(status);
    return true;
  }
  isWaiting(id: string): boolean {
    return this.#waiting.has(id);
  }
}

/** Argument binding and host execution shared by run_command and request_command. */
export function createRunEngine(deps: CoreDeps) {
  const now = () => deps.clock.now().toISOString();

  /**
   * Binds and validates arguments, resolving path params inside the project
   * root and checking values read from the project. `notes` are details the
   * approval shows (what a project-defined script runs).
   */
  async function bind(
    root: string,
    cmd: EffectiveCommand,
    args: Record<string, unknown>,
  ): Promise<Result<{ values: Record<string, string>; notes: string[] }, DomainError>> {
    const issues: { path: string; message: string }[] = [];
    const values: Record<string, string> = {};
    const notes: string[] = [];
    for (const key of Object.keys(args)) {
      if (!(key in cmd.spec.params)) issues.push({ path: key, message: 'unknown argument' });
    }
    for (const [name, spec] of Object.entries(cmd.spec.params)) {
      const value = args[name] ?? spec.default;
      if (value === undefined) {
        // Optional params and flags are simply left out of the argv.
        if (!spec.optional && !spec.flag) issues.push({ path: name, message: 'is required' });
        continue;
      }
      const problem = valueProblem(spec, value);
      if (problem) {
        issues.push({ path: name, message: problem });
        continue;
      }
      if (spec.flag) {
        if (value === true) values[name] = spec.flag;
        continue;
      }
      if (spec.valuesFrom) {
        // Read again on every run: the project file may have changed since the agent listed it.
        const allowed = await readProjectValues(deps, spec.valuesFrom, root);
        const hit = allowed.ok ? allowed.value.find((v) => v.value === value) : undefined;
        if (!allowed.ok) issues.push({ path: name, message: allowed.error });
        else if (!hit) issues.push({ path: name, message: `must be one of the project's ${spec.valuesFrom}: ${allowed.value.map((v) => v.value).join(', ') || '(none found)'}` });
        if (!hit) continue;
        if (hit.detail) notes.push(`${name} ${hit.value} runs: ${hit.detail}`);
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
    return issues.length ? err(errors.invalidArguments(issues)) : ok({ values, notes });
  }

  async function finishRun(run: CommandRun, patch: Partial<CommandRun>): Promise<CommandRun> {
    const done = { ...run, ...patch };
    await deps.runs.save(done);
    deps.events.publish({
      type: 'CommandRunFinished',
      at: done.finishedAt ?? now(),
      projectId: done.projectId,
      worktreeId: done.worktreeId,
      runId: done.id,
      commandId: done.commandId,
      status: done.status,
      exitCode: done.exitCode,
      durationMs: done.durationMs,
    });
    return done;
  }

  /** A fresh audit record for a run in this worktree. */
  function newRun(ctx: AgentContext, worktree: Worktree, cmd: EffectiveCommand, args: Record<string, unknown>): CommandRun {
    return {
      id: deps.ids.next('run'),
      projectId: ctx.projectId,
      worktreeId: ctx.worktreeId,
      branch: worktree.branch,
      commandId: cmd.spec.id,
      paletteId: cmd.paletteId,
      paletteVersion: cmd.paletteVersion,
      args,
      argv: [],
      cwd: worktree.hostPath ?? '',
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
  }

  /** Binds arguments and the working folder; the run is saved, not started. `notes` go to the approval. */
  async function prepare(run: CommandRun, cmd: EffectiveCommand, root: string): Promise<Result<{ run: CommandRun; notes: string[] }, DomainError>> {
    const bound = await bind(root, cmd, run.args);
    if (!bound.ok) return bound;
    const argv = expandExec(cmd.spec.exec, bound.value.values);
    let cwd = root;
    if (cmd.spec.cwd) {
      const resolved = await deps.folders.resolveInside(root, cmd.spec.cwd);
      if (!resolved) return err(errors.commandNotAllowed(cmd.spec.id, `its cwd ${cmd.spec.cwd} is not inside the project`));
      cwd = resolved;
    }
    const prepared = { ...run, argv, cwd };
    await deps.runs.save(prepared);
    return ok({ run: prepared, notes: bound.value.notes });
  }

  /** What a host command gets: PATH, a few basics, and the variables its spec lists. */
  function hostEnv(cmd: EffectiveCommand): Record<string, string> {
    const env: Record<string, string> = { PATH: deps.settings.host.path };
    for (const name of [...BASE_ENV, ...cmd.spec.env]) {
      const value = deps.settings.host.env[name];
      if (value !== undefined) env[name] = value;
    }
    return env;
  }

  /** Runs an allowed, prepared command on the host and records the outcome. */
  async function execute(prepared: CommandRun, cmd: EffectiveCommand): Promise<Result<RunResult, DomainError>> {
    const run: CommandRun = { ...prepared, status: 'running', startedAt: now() };
    await deps.runs.save(run);
    deps.events.publish({ type: 'CommandRunStarted', at: run.startedAt, projectId: run.projectId, runId: run.id, commandId: run.commandId });

    const env = hostEnv(cmd);
    const started = deps.clock.now().getTime();
    try {
      const r = await deps.runner.run(run.argv, {
        cwd: run.cwd,
        env,
        timeoutMs: cmd.spec.timeoutSec * 1000,
        maxOutputBytes: MAX_STORED,
      });
      const durationMs = deps.clock.now().getTime() - started;
      const missing = r.exitCode === 127 && /ENOENT/.test(r.stderr) ? notOnPath(run.argv[0] ?? '', env.PATH ?? '') : null;
      const stderr = missing ? `${r.stderr}${missing}\n` : r.stderr;
      await finishRun(run, {
        status: missing ? 'failed' : 'finished',
        exitCode: r.exitCode,
        stdout: r.stdout,
        stderr,
        truncated: r.truncated,
        error: missing ?? (r.timedOut ? `timed out after ${cmd.spec.timeoutSec}s` : null),
        finishedAt: now(),
        durationMs,
      });
      return ok({
        runId: run.id,
        exitCode: r.exitCode,
        timedOut: r.timedOut,
        durationMs,
        stdout: tail(r.stdout, REPLY_STDOUT),
        stderr: tail(stderr, REPLY_STDERR),
        truncated: r.truncated || r.stdout.length > REPLY_STDOUT || stderr.length > REPLY_STDERR,
      });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      await finishRun(run, { status: 'failed', error: message, finishedAt: now() });
      return err(errors.sandboxStepFailed('run', message));
    }
  }

  /**
   * Shows the prepared run in the approvals list and waits for the user. Not
   * approved (denied or expired): the run is finished as denied and an error returned.
   */
  async function askUser(gate: DecisionGate, run: CommandRun, description: string): Promise<Result<CommandRun, DomainError>> {
    const approval: ApprovalRequest = {
      id: deps.ids.next('apr'),
      runId: run.id,
      projectId: run.projectId,
      worktreeId: run.worktreeId,
      commandId: run.commandId,
      description,
      argv: run.argv,
      cwd: run.cwd,
      status: 'pending',
      reason: null,
      createdAt: now(),
      expiresAt: new Date(deps.clock.now().getTime() + deps.settings.approvalTimeoutMs).toISOString(),
      decidedAt: null,
    };
    await deps.approvals.save(approval);
    deps.events.publish({ type: 'ApprovalRequested', at: approval.createdAt, projectId: run.projectId, approval });
    const status = await gate.wait(approval.id, deps.settings.approvalTimeoutMs, deps.timers);
    const decided = (await deps.approvals.get(approval.id)) ?? approval;
    if (status === 'expired') {
      const expired = { ...decided, status: 'expired' as const, decidedAt: now() };
      await deps.approvals.save(expired);
      deps.events.publish({ type: 'ApprovalDecided', at: now(), projectId: run.projectId, approval: expired });
    }
    if (status !== 'approved') {
      await finishRun(run, { decision: status, status: 'denied', error: decided.reason, finishedAt: now() });
      return err(errors.approvalDenied(approval.id, status, decided.reason));
    }
    return ok({ ...run, decision: 'approved' });
  }

  return { now, bind, finishRun, newRun, prepare, execute, askUser, hostEnv };
}

export type RunEngine = ReturnType<typeof createRunEngine>;

/** Says where HostBridge looked, so the fix is on the host side, not a shell wrapper in the command. */
export function notOnPath(program: string, path: string): string {
  if (program.includes('/')) return `${program} does not exist on this Mac.`;
  return (
    `${program} was not found on HostBridge's PATH (${path}). HostBridge takes the PATH from your login shell when it starts: ` +
    `restart HostBridge after installing or changing PATH, or set HB_COMMAND_PATH.`
  );
}
