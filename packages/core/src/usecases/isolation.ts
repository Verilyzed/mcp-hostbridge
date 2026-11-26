import type { IsolationReport, Sandbox } from '../domain/sandbox';
import { isolationProbeArgv, parseIsolationProbe } from '../sandbox/isolation-probe';
import type { CoreDeps } from './deps';

/** Runs the isolation probe in a running sandbox, stores and publishes the report. */
export async function runIsolationCheck(
  deps: CoreDeps,
  projectId: string,
  worktreeId: string,
  sandbox: Sandbox,
): Promise<IsolationReport> {
  const result = await deps.provider.exec(sandbox.ref, isolationProbeArgv(sandbox.guestPath), {
    cwd: '/',
    timeoutMs: 30_000,
  });
  const report = parseIsolationProbe(result.stdout, sandbox.guestPath, deps.clock.now().toISOString());
  if (result.exitCode !== 0) {
    report.ok = false;
    report.checks.unshift({
      id: 'probe-exit',
      ok: false,
      detail: `Probe exited with ${result.exitCode}: ${result.stderr.trim().slice(0, 300)}`,
    });
  }
  await deps.sandboxes.save({ ...sandbox, isolation: report });
  deps.events.publish({
    type: 'SandboxIsolationChecked',
    at: report.checkedAt,
    projectId,
    worktreeId,
    sandboxName: sandbox.ref.name,
    report,
  });
  return report;
}
