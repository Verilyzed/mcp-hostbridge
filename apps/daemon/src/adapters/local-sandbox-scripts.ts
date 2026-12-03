import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ExecResult, ProcessRunner } from '@hostbridge/core';
import type { FakeProviderOptions } from '@hostbridge/provider-fake';
import { baseEnv } from './process-runner';

/**
 * For the fake provider (dev mode and tests): runs the isolated-mode git
 * scripts for real on this machine, with each fake sandbox's /workspace
 * mapped to `<root>/<sandbox id>` (paths below it map the same way). Nothing else of a sandbox is simulated.
 */
export function localSandboxScripts(runner: ProcessRunner, root: string): NonNullable<FakeProviderOptions['onScript']> {
  return async ({ name, argv, opts, machine }): Promise<ExecResult | undefined> => {
    const workspace = join(root, machine.id);
    // The sandbox's /workspace and everything below it live under `workspace` here.
    const mapPath = (a: string) => (a === '/workspace' || a.startsWith('/workspace/') ? join(workspace, a.slice('/workspace'.length)) : a);
    if (name === 'hb-workspace-prepare') {
      mkdirSync(workspace, { recursive: true });
      return { exitCode: 0, stdout: '', stderr: '' };
    }
    if (!name.startsWith('hb-git-')) return undefined;
    const local = argv.map((a, i) => (i >= 4 ? mapPath(a) : a));
    const r = await runner.run(local, {
      cwd: root,
      env: { ...baseEnv(), GIT_CONFIG_NOSYSTEM: '1', HOME: root },
      timeoutMs: opts.timeoutMs ?? 120_000,
      ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
      ...(opts.stdinFile !== undefined ? { stdinFile: opts.stdinFile } : {}),
      ...(opts.stdoutFile !== undefined ? { stdoutFile: opts.stdoutFile } : {}),
      ...(opts.maxStdoutBytes !== undefined ? { maxOutputBytes: opts.maxStdoutBytes } : {}),
    });
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated };
  };
}
