import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import type { BackgroundProcess, LineProcess, ProcessRunner, ProcessRunOptions, ProcessRunResult, ProcessSpawner, ProcessSupervisor } from '@hostbridge/core';

const DEFAULT_MAX = 1024 * 1024;

/** Variables a child may inherit when the caller passes no explicit env. */
const BASE_ENV_KEYS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL'];

export function baseEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of BASE_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * argv execution without a shell: timeout (TERM, then KILL), output caps and an
 * environment allowlist. A missing program resolves with exit code 127.
 */
export class NodeProcessRunner implements ProcessRunner {
  run(argv: readonly string[], opts: ProcessRunOptions = {}): Promise<ProcessRunResult> {
    const [program, ...args] = argv;
    if (!program) return Promise.reject(new Error('empty argv'));
    const max = opts.maxOutputBytes ?? DEFAULT_MAX;

    return new Promise((resolve) => {
      const child = spawn(program, args, {
        cwd: opts.cwd,
        env: opts.env ?? baseEnv(),
        shell: false,
        stdio: [opts.stdin === undefined && opts.stdinFile === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      });
      let extraErr = '';
      if (child.stdin) {
        child.stdin.on('error', () => {});
        if (opts.stdinFile !== undefined) {
          const source = createReadStream(opts.stdinFile);
          source.on('error', (e) => {
            extraErr += `cannot read ${opts.stdinFile}: ${e.message}\n`;
            child.stdin?.destroy();
          });
          source.pipe(child.stdin);
        } else if (opts.stdin !== undefined) child.stdin.end(opts.stdin);
      }
      const out = collector(max);
      const err = collector(max);
      let timedOut = false;
      let settled = false;
      // Binary stdout to a file, with the same cap: past it the child is killed.
      const file = opts.stdoutFile === undefined ? null : createWriteStream(opts.stdoutFile);
      let fileBytes = 0;
      let fileCut = false;
      const fileDone = file
        ? new Promise<void>((done) => {
            file.on('finish', () => done());
            file.on('error', (e) => {
              extraErr += `cannot write ${opts.stdoutFile}: ${e.message}\n`;
              done();
            });
          })
        : Promise.resolve();
      if (file) {
        child.stdout?.on('data', (chunk: Buffer) => {
          if (fileCut) return;
          fileBytes += chunk.length;
          if (fileBytes > max) {
            fileCut = true;
            child.kill('SIGKILL');
            return;
          }
          file.write(chunk);
        });
        child.stdout?.on('end', () => file.end());
      } else child.stdout?.on('data', out.push);
      child.stderr?.on('data', err.push);

      const timer =
        opts.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              child.kill('SIGTERM');
              setTimeout(() => child.kill('SIGKILL'), 2000).unref();
            }, opts.timeoutMs);

      const finish = (exitCode: number, why = '') => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (file && !file.writableFinished) file.end();
        void fileDone.then(() =>
          resolve({
            exitCode,
            stdout: out.text(),
            stderr: err.text() + extraErr + why,
            timedOut,
            truncated: out.truncated() || err.truncated() || fileCut,
          }),
        );
      };
      child.on('error', (e: NodeJS.ErrnoException) => finish(e.code === 'ENOENT' ? 127 : 126, `${e.message}\n`));
      child.on('close', (code, signal) => finish(code ?? (signal ? 128 : 1)));
    });
  }
}

function collector(max: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  let cut = false;
  return {
    push: (chunk: Buffer) => {
      if (size >= max) {
        cut = true;
        return;
      }
      const room = max - size;
      if (chunk.length > room) cut = true;
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      chunks.push(part);
      size += part.length;
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
    truncated: () => cut,
  };
}

/** Long-running child with newline-delimited stdio (no shell). */
export class NodeProcessSpawner implements ProcessSpawner {
  spawn(argv: readonly string[], opts: { env?: Record<string, string>; cwd?: string } = {}): LineProcess {
    const [program, ...args] = argv;
    if (!program) throw new Error('empty argv');
    const child = spawn(program, args, { cwd: opts.cwd, env: opts.env ?? baseEnv(), shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    const lineHandlers: ((line: string) => void)[] = [];
    const stderrHandlers: ((text: string) => void)[] = [];
    const exitHandlers: ((code: number | null) => void)[] = [];
    let exited = false;
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buf += chunk;
      let i = buf.indexOf('\n');
      while (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) for (const h of lineHandlers) h(line);
        i = buf.indexOf('\n');
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (t: string) => {
      for (const h of stderrHandlers) h(t);
    });
    child.stdin.on('error', () => {});
    const exit = (code: number | null) => {
      if (exited) return;
      exited = true;
      for (const h of exitHandlers) h(code);
    };
    child.on('error', () => exit(127));
    child.on('close', (code) => exit(code));
    return {
      writeLine: (line) => !exited && child.stdin.writable && child.stdin.write(`${line}\n`) !== undefined,
      onLine: (h) => void lineHandlers.push(h),
      onStderr: (h) => void stderrHandlers.push(h),
      onExit: (h) => {
        if (exited) h(child.exitCode);
        else exitHandlers.push(h);
      },
      kill: () => {
        if (!exited) child.kill('SIGTERM');
      },
    };
  }
}

const STOP_GRACE_MS = 5000;

/**
 * Background commands: one process group per command (so stopping it also ends
 * what it started, e.g. Flutter's helpers), stdout and stderr merged, stdin a
 * pipe for declared keys. Stop: TERM to the group, KILL after a grace period.
 */
export class NodeProcessSupervisor implements ProcessSupervisor {
  start(argv: readonly string[], opts: { cwd: string; env: Record<string, string> }): BackgroundProcess {
    const [program, ...args] = argv;
    if (!program) throw new Error('empty argv');
    const output: ((text: string) => void)[] = [];
    const exits: ((code: number | null) => void)[] = [];
    let exited = false;
    let exitCode: number | null = null;
    const exitedPromise = new Promise<void>((resolve) => exits.push(() => resolve()));
    const emit = (text: string) => {
      for (const h of output) h(text);
    };
    const exit = (code: number | null) => {
      if (exited) return;
      exited = true;
      exitCode = code;
      for (const h of exits) h(code);
    };
    const child = spawn(program, args, { cwd: opts.cwd, env: opts.env, shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', emit);
    child.stderr.on('data', emit);
    child.stdin.on('error', () => {});
    child.on('error', (e: NodeJS.ErrnoException) => {
      emit(`${e.message}\n`);
      exit(e.code === 'ENOENT' ? 127 : 126);
    });
    child.on('close', (code, signal) => exit(code ?? (signal ? null : 1)));
    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, sig);
      } catch {
        /* already gone */
      }
    };
    return {
      onOutput: (h) => void output.push(h),
      onExit: (h) => {
        if (exited) h(exitCode);
        else exits.push(h);
      },
      write: (text) => !exited && child.stdin.writable && child.stdin.write(text) !== undefined,
      stop: async () => {
        if (exited) return;
        signalGroup('SIGTERM');
        const killer = setTimeout(() => signalGroup('SIGKILL'), STOP_GRACE_MS);
        await exitedPromise;
        clearTimeout(killer);
      },
    };
  }
}
