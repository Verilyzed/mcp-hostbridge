import type { IsolationReport, Sandbox } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';

/** What a probe is held against: a worktree, or (empty sandbox) just a mode. */
export type ProbeSubject = Pick<Worktree, 'projectId' | 'id' | 'mode' | 'hostPath' | 'gitCommonDir' | 'guestPath'>;
import { isolationProbeArgv, parseIsolationProbe } from '../sandbox/isolation-probe';
import { probeExpectation } from '../sandbox/workspace';
import type { CoreDeps } from './deps';

/** Runs the isolation probe in a running sandbox, stores and publishes the report. */
export async function runIsolationCheck(
  deps: CoreDeps,
  worktree: ProbeSubject,
  sandbox: Sandbox,
): Promise<IsolationReport> {
  const projectId = worktree.projectId;
  const worktreeId = worktree.id;
  const expectation = probeExpectation(worktree);
  const result = await deps.provider.exec(sandbox.ref, isolationProbeArgv(expectation.workspace), {
    cwd: '/',
    timeoutMs: 30_000,
  });
  const report = parseIsolationProbe(result.stdout, expectation, deps.clock.now().toISOString());
  if (result.exitCode !== 0) {
    report.ok = false;
    report.checks.unshift({
      id: 'probe-exit',
      ok: false,
      detail: `Probe exited with ${result.exitCode}: ${result.stderr.trim().slice(0, 300)}`,
    });
  }
  await deps.sandboxes.update(sandbox.id, { isolation: report });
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
