import type { DomainError } from '../domain/errors';
import { errors } from '../domain/errors';
import type { Project } from '../domain/project';
import type { IsolationReport, Sandbox, SandboxMount, SandboxRef, SandboxSpec } from '../domain/sandbox';
import type { ProvisionStep } from '../domain/worktree';
import { installGuestArgv, registerMcpArgv, rootBootstrapArgv } from '../sandbox/bootstrap';
import type { CoreDeps } from './deps';
import { type ProbeSubject, runIsolationCheck } from './isolation';

/** The steps that belong to the sandbox, not to a worktree in it. */
export type SandboxStep = Extract<ProvisionStep, 'sandbox.create' | 'sandbox.start' | 'sandbox.verify' | 'sandbox.bootstrap'>;

export interface SandboxPlan {
  /** The record, when there is one (a retry, a joined sandbox, a standalone one made ahead). */
  sandbox: Sandbox | null;
  /** Used when a record has to be made. */
  id: string;
  mode: Sandbox['mode'];
  keep: boolean;
  /** Provider-visible machine name, used when a machine has to be made. */
  name: string;
  mounts: SandboxMount[];
  /** What the isolation probe is held against. */
  subject: ProbeSubject;
}

export type SandboxOutcome = { kind: 'ready'; sandbox: Sandbox } | { kind: 'isolation'; report: IsolationReport; error: DomainError };

/**
 * Brings a sandbox to `ready`: create its machine (or keep the one it has), start
 * it, prove it sees only what its mode allows, bootstrap it. Every step is
 * idempotent, so a retry runs the same sequence; a sandbox another worktree
 * already set up is not bootstrapped again. A failure leaves it `failed` with the
 * reason. `before(step)` and `after(step)` let the caller track progress; a thrown
 * error is the step's failure (the caller knows which step it was).
 */
export async function runSandboxSteps(
  deps: CoreDeps,
  project: Project,
  plan: SandboxPlan,
  hooks: { before: (step: SandboxStep) => void; after: (step: SandboxStep, sandbox: Sandbox) => Promise<void>; worktreeId?: string },
): Promise<SandboxOutcome> {
  let sandbox = plan.sandbox;
  const fail = async (message: string) => {
    if (sandbox) await deps.sandboxes.update(sandbox.id, { state: 'failed', lastError: message });
    changed(deps, project.id, plan.id, 'failed');
  };
  try {
    hooks.before('sandbox.create');
    const spec: SandboxSpec = { name: plan.name, image: deps.settings.sandboxImage, mounts: plan.mounts, isolateNetwork: deps.settings.isolateNetwork };
    if (!sandbox || !sandbox.ref.id || (await deps.provider.status(sandbox.ref)) === 'missing') {
      const ref = await createMachine(deps, spec);
      sandbox = {
        id: sandbox?.id ?? plan.id,
        projectId: project.id,
        mode: plan.mode,
        keep: sandbox?.keep ?? plan.keep,
        ref,
        guestUser: null,
        isolation: null,
        state: 'creating',
        lastError: null,
        customized: false,
        createdAt: deps.clock.now().toISOString(),
      };
      await deps.sandboxes.save(sandbox);
      deps.events.publish({ type: 'SandboxCreated', at: sandbox.createdAt, projectId: project.id, worktreeId: hooks.worktreeId ?? '', sandboxName: ref.name });
    } else if (sandbox.state !== 'creating') {
      sandbox = { ...sandbox, state: 'creating', lastError: null };
      await deps.sandboxes.update(sandbox.id, { state: 'creating', lastError: null });
    }
    changed(deps, project.id, sandbox.id, 'creating');
    await hooks.after('sandbox.create', sandbox);

    hooks.before('sandbox.start');
    if ((await deps.provider.status(sandbox.ref)) !== 'running') await deps.provider.start(sandbox.ref);
    await hooks.after('sandbox.start', sandbox);

    // A sandbox that sees more than it should is never left running.
    hooks.before('sandbox.verify');
    const report = await runIsolationCheck(deps, plan.subject, sandbox);
    if (!report.ok) {
      await deps.provider.stop(sandbox.ref).catch(() => {});
      const error = errors.isolationViolated(report);
      await fail(error.message);
      return { kind: 'isolation', report, error };
    }
    await hooks.after('sandbox.verify', sandbox);

    // Node, Claude Code, guest agent, MCP registration (only inside a proven-isolated sandbox).
    hooks.before('sandbox.bootstrap');
    let guestUser = sandbox.guestUser;
    if (deps.settings.guestAgent !== null && guestUser === null) {
      guestUser = await bootstrap(deps, sandbox.ref, deps.settings.guestAgent, project.stack.aptPackages);
      await deps.sandboxes.update(sandbox.id, { guestUser });
    }
    await hooks.after('sandbox.bootstrap', sandbox);

    await deps.sandboxes.update(sandbox.id, { state: 'ready', lastError: null });
    sandbox = { ...sandbox, guestUser, isolation: report, state: 'ready', lastError: null };
    changed(deps, project.id, sandbox.id, 'ready');
    return { kind: 'ready', sandbox };
  } catch (e) {
    await fail(e instanceof Error ? e.message : String(e));
    throw e;
  }
}

function changed(deps: CoreDeps, projectId: string, sandboxId: string, change: 'creating' | 'ready' | 'failed' | 'started' | 'stopped' | 'removed' | 'updated') {
  deps.events.publish({ type: 'SandboxStateChanged', at: deps.clock.now().toISOString(), projectId, sandboxId, change });
}
export { changed as publishSandboxChange };

async function bootstrap(deps: CoreDeps, ref: SandboxRef, guestSource: string, aptPackages: string[]): Promise<string> {
  const check = async (label: string, r: { exitCode: number; stderr: string; stdout: string }) => {
    if (r.exitCode !== 0) {
      const detail = (r.stderr || r.stdout).trim().split('\n').slice(-5).join(' | ');
      throw new Error(`${label} exited with ${r.exitCode}: ${detail}`);
    }
    return r;
  };
  const who = await check('id', await deps.provider.exec(ref, ['id', '-un'], { timeoutMs: 30_000 }));
  const guestUser = who.stdout.trim() || 'root';
  await check('bootstrap', await deps.provider.exec(ref, rootBootstrapArgv(aptPackages), { user: 'root', cwd: '/', timeoutMs: 20 * 60_000 }));
  await check('guest agent install', await deps.provider.exec(ref, installGuestArgv(), { user: 'root', cwd: '/', stdin: guestSource, timeoutMs: 60_000 }));
  await check('MCP registration', await deps.provider.exec(ref, registerMcpArgv(), { user: guestUser, timeoutMs: 120_000 }));
  return guestUser;
}

async function createMachine(deps: CoreDeps, spec: SandboxSpec): Promise<SandboxRef> {
  const clash = (await deps.provider.list()).find((ref) => ref.name === spec.name);
  if (clash) {
    // Never adopt a sandbox HostBridge has no record of: it may mount other folders.
    throw new Error(`A sandbox named ${spec.name} already exists but is not managed by this project. Remove it in ${deps.provider.id} and retry.`);
  }
  return deps.provider.create(spec);
}
