import { spawn } from 'node:child_process';
import type { ProcessRunner, ProcessRunOptions, ProcessRunResult } from '@hostbridge/core';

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
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const out = collector(max);
      const err = collector(max);
      let timedOut = false;
      let settled = false;
      child.stdout.on('data', out.push);
      child.stderr.on('data', err.push);

      const timer =
        opts.timeoutMs === undefined
          ? undefined
          : setTimeout(() => {
              timedOut = true;
              child.kill('SIGTERM');
              setTimeout(() => child.kill('SIGKILL'), 2000).unref();
            }, opts.timeoutMs);

      const finish = (exitCode: number, extraErr = '') => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({
          exitCode,
          stdout: out.text(),
          stderr: err.text() + extraErr,
          timedOut,
          truncated: out.truncated() || err.truncated(),
        });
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
