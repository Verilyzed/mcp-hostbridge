import type { CommandRun } from '../domain/audit';
import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { EffectiveCommand } from '../policy/command-policy';
import type { BackgroundProcess } from '../ports/process-runner';
import type { CoreDeps } from './deps';
import { OutputBuffer } from './output-buffer';
import { type AgentContext, createRunEngine, notOnPath } from './run-engine';

/** At most this many background commands per worktree. */
export const MAX_BACKGROUND_PER_WORKTREE = 3;
const DEFAULT_MAX_DURATION_SEC = 8 * 60 * 60;
/** Without a `ready` pattern, start returns after this long (so a failed start still shows). */
const NO_READY_WAIT_MS = 1500;
const START_REPLY = 20_000;
/** How much recent output the `ready` pattern is matched against (it may span chunks). */
const READY_WINDOW = 8192;

/** What `run_command` returns for a background command. */
export interface BackgroundStarted {
  runId: string;
  kind: 'background';
  status: 'running' | 'finished';
  /** The command's `ready` pattern showed (true when it has none and it still runs). */
  ready: boolean;
  exitCode: number | null;
  /** The newest output so far. */
  output: string;
  /** Read on from here with get_command_log. */
  outputOffset: number;
  /** Keys send_command_input accepts, with what each does. */
  input: Record<string, string>;
}

/** A background command that is running now (for the agent and the worktree card). */
export interface RunningCommand {
  runId: string;
  projectId: string;
  worktreeId: string;
  commandId: string;
  argv: string[];
  startedAt: string;
  input: Record<string, string>;
  outputTotal: number;
}

interface Entry {
  run: CommandRun;
  cmd: EffectiveCommand;
  process: BackgroundProcess;
  buffer: OutputBuffer;
  ready: boolean;
  exitCode: number | null;
  done: boolean;
  /** Why HostBridge stopped it, for the audit log. */
  stopReason: string | null;
  finished: Promise<void>;
  wake: () => void;
  cancelMaxDuration: () => void;
}

/** The background commands running now. Lives as long as the daemon, shared by every use case that starts or stops them. */
export class BackgroundRegistry {
  readonly entries = new Map<string, Entry>();
  inWorktree(worktreeId: string): Entry[] {
    return [...this.entries.values()].filter((e) => e.run.worktreeId === worktreeId);
  }
}

/**
 * Background commands (`kind: background`): started after the usual approval,
 * then kept running: the agent reads their output, sends one of the declared
 * keys, and stops them. HostBridge stops them at their maximum duration, when
 * the worktree or its sandbox goes away, and when the daemon exits.
 */
export function backgroundRunUseCases(deps: CoreDeps, registry: BackgroundRegistry) {
  const engine = createRunEngine(deps);

  const describe = (e: Entry): BackgroundStarted => ({
    runId: e.run.id,
    kind: 'background',
    status: e.done ? 'finished' : 'running',
    ready: e.ready,
    exitCode: e.exitCode,
    output: e.buffer.tail(START_REPLY),
    outputOffset: e.buffer.total,
    input: e.cmd.spec.input ?? {},
  });

  const info = (e: Entry): RunningCommand => ({
    runId: e.run.id,
    projectId: e.run.projectId,
    worktreeId: e.run.worktreeId,
    commandId: e.run.commandId,
    argv: e.run.argv,
    startedAt: e.run.startedAt,
    input: e.cmd.spec.input ?? {},
    outputTotal: e.buffer.total,
  });

  /** The agent may only touch runs of its own worktree. */
  function own(ctx: AgentContext | null, runId: string): Result<Entry, DomainError> {
    const e = registry.entries.get(runId);
    if (!e || (ctx && (e.run.projectId !== ctx.projectId || e.run.worktreeId !== ctx.worktreeId))) return err(errors.runNotFound(runId));
    return ok(e);
  }

  async function finish(e: Entry, code: number | null) {
    if (e.done) return;
    e.done = true;
    e.exitCode = code;
    e.cancelMaxDuration();
    registry.entries.delete(e.run.id);
    const output = e.buffer.text();
    const missing = code === 127 && /ENOENT/.test(output) ? notOnPath(e.run.argv[0] ?? '', engine.hostEnv(e.cmd).PATH ?? '') : null;
    await engine.finishRun(e.run, {
      status: missing ? 'failed' : 'finished',
      exitCode: code,
      stdout: missing ? `${output}${missing}\n` : output,
      truncated: e.buffer.total > output.length,
      error: missing ?? e.stopReason,
      finishedAt: engine.now(),
      durationMs: deps.clock.now().getTime() - new Date(e.run.startedAt).getTime(),
    });
    e.wake();
  }

  async function stop(e: Entry, reason: string) {
    if (e.done) return;
    e.stopReason ??= reason;
    e.buffer.append(`\n[HostBridge] ${reason}\n`);
    await e.process.stop();
    await e.finished;
  }

  return {
    /** Starts an allowed, prepared background command (after approval). */
    async startBackground(prepared: CommandRun, cmd: EffectiveCommand): Promise<Result<BackgroundStarted, DomainError>> {
      if (registry.inWorktree(prepared.worktreeId).length >= MAX_BACKGROUND_PER_WORKTREE) {
        const reason = `${MAX_BACKGROUND_PER_WORKTREE} background commands already run in this worktree; stop one first (list_running_commands)`;
        await engine.finishRun(prepared, { status: 'failed', error: reason, finishedAt: engine.now() });
        return err(errors.commandNotAllowed(cmd.spec.id, reason));
      }
      const run: CommandRun = { ...prepared, status: 'running', startedAt: engine.now() };
      await deps.runs.save(run);
      deps.events.publish({ type: 'CommandRunStarted', at: run.startedAt, projectId: run.projectId, runId: run.id, commandId: run.commandId });

      const ready = cmd.spec.ready ? new RegExp(cmd.spec.ready, 'u') : null;
      let wake = () => {};
      let markFinished = () => {};
      const finished = new Promise<void>((resolve) => {
        markFinished = resolve;
      });
      const e: Entry = {
        run,
        cmd,
        process: deps.supervisor.start(run.argv, { cwd: run.cwd, env: engine.hostEnv(cmd) }),
        buffer: new OutputBuffer(),
        ready: false,
        exitCode: null,
        done: false,
        stopReason: null,
        finished,
        wake: () => wake(),
        cancelMaxDuration: () => {},
      };
      registry.entries.set(run.id, e);
      const maxSec = cmd.spec.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC;
      e.cancelMaxDuration = deps.timers.after(maxSec * 1000, () => void stop(e, `stopped after its maximum duration (${maxSec}s)`));

      e.process.onOutput((text) => {
        e.buffer.append(text);
        if (ready && !e.ready && ready.test(e.buffer.tail(READY_WINDOW))) {
          e.ready = true;
          e.wake();
        }
      });
      e.process.onExit((code) => void finish(e, code).then(markFinished));

      // Back to the agent when it is ready, has ended, or the start timeout passed (it keeps running).
      await new Promise<void>((resolve) => {
        const cancel = deps.timers.after(ready ? cmd.spec.timeoutSec * 1000 : NO_READY_WAIT_MS, resolve);
        wake = () => {
          cancel();
          resolve();
        };
        if (e.ready || e.done) wake();
      });
      if (!ready && !e.done) e.ready = true;
      return ok(describe(e));
    },

    /** Writes one declared key to a background command's input (no approval: the keys were approved with it). */
    async sendCommandInput(ctx: AgentContext | null, runId: string, key: string): Promise<Result<{ runId: string; sent: string; outputOffset: number }, DomainError>> {
      const found = own(ctx, runId);
      if (!found.ok) return found;
      const e = found.value;
      const keys = e.cmd.spec.input ?? {};
      const what = keys[key];
      if (what === undefined) {
        const allowed = Object.entries(keys).map(([k, v]) => `${k} (${v})`).join(', ');
        return err(errors.invalidArguments([{ path: 'key', message: allowed ? `must be one of: ${allowed}` : `${e.cmd.spec.id} takes no input` }]));
      }
      const offset = e.buffer.total;
      e.buffer.append(`\n[HostBridge] sent ${key}: ${what}${ctx ? '' : ' (by the user)'}\n`);
      if (!e.process.write(key)) return err(errors.runNotFound(runId));
      return ok({ runId, sent: key, outputOffset: offset });
    },

    /** Stops a background command; the result is in the audit log like any run. */
    async stopCommand(ctx: AgentContext | null, runId: string): Promise<Result<{ runId: string; exitCode: number | null }, DomainError>> {
      const found = own(ctx, runId);
      if (!found.ok) return found;
      await stop(found.value, ctx ? 'stopped by the agent' : 'stopped by the user');
      return ok({ runId, exitCode: found.value.exitCode });
    },

    /** The agent's own worktree. */
    listRunningCommands: (ctx: AgentContext): RunningCommand[] =>
      registry.inWorktree(ctx.worktreeId).filter((e) => e.run.projectId === ctx.projectId).map(info),

    /** For the UI: a project's running background commands. */
    listProjectRunningCommands: (projectId: string): RunningCommand[] =>
      [...registry.entries.values()].filter((e) => e.run.projectId === projectId).map(info),

    /** Live output while it runs; null when the run is not running (read the stored log then). */
    readRunningOutput(runId: string, offset: number, limit: number) {
      const e = registry.entries.get(runId);
      if (!e) return null;
      return { ...e.buffer.read(offset, limit), total: e.buffer.total, projectId: e.run.projectId };
    },

    /** When a worktree is deleted or its sandbox stops. */
    async stopWorktreeCommands(worktreeId: string, reason: string): Promise<number> {
      const list = registry.inWorktree(worktreeId);
      await Promise.all(list.map((e) => stop(e, reason)));
      return list.length;
    },

    /** When the daemon exits. */
    async stopAllCommands(reason: string): Promise<number> {
      const list = [...registry.entries.values()];
      await Promise.all(list.map((e) => stop(e, reason)));
      return list.length;
    },
  };
}

