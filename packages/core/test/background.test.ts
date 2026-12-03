import { describe, expect, it } from 'vitest';
import type { BackgroundStarted } from '../src/usecases/background-runs';
import { harness } from './harness';

const tools = {
  schemaVersion: 2,
  id: 'dev',
  name: 'Dev',
  version: '1.0.0',
  commands: [
    {
      id: 'app_run',
      kind: 'background',
      description: 'Run the app with hot reload',
      exec: ['flutter', 'run', '-d', '{{device}}'],
      params: { device: { type: 'string', pattern: '[a-z0-9-]{1,40}' } },
      ready: 'Flutter run key commands',
      input: { r: 'hot reload', q: 'quit' },
      timeoutSec: 900,
      maxDurationSec: 3600,
      approval: 'auto',
    },
    { id: 'watch', kind: 'background', description: 'Watch', exec: ['dart', 'run', 'build_runner', 'watch'], approval: 'auto' },
  ],
};

async function setup() {
  const h = harness();
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  const installed = await h.uc.installPaletteFile(added.value.id, tools);
  if (!installed.ok) throw new Error(installed.error.message);
  const ctx = { projectId: added.value.id, worktreeId: added.value.worktrees[0]?.id ?? '' };
  return { ...h, ctx };
}

/** Starts app_run; the fake app prints its key help when started. */
async function started(h: Awaited<ReturnType<typeof setup>>) {
  h.supervisor.onStart = (p) => p.emit('Launching lib/main.dart...\nFlutter run key commands.\nr Hot reload.\n');
  const r = await h.uc.runCommand(h.ctx, 'app_run', { device: 'iphone-16' });
  if (!r.ok) throw new Error(r.error.message);
  return { result: r.value as BackgroundStarted, process: h.supervisor.started[0] };
}

describe('background commands', () => {
  it('start, return once ready with the output so far, and keep running', async () => {
    const h = await setup();
    const { result, process } = await started(h);
    expect(result).toMatchObject({ kind: 'background', status: 'running', ready: true, exitCode: null, input: { r: 'hot reload', q: 'quit' } });
    expect(result.output).toMatch(/Flutter run key commands/);
    expect(process?.argv).toEqual(['flutter', 'run', '-d', 'iphone-16']);
    expect(process?.opts).toMatchObject({ cwd: '/Users/dev/shop', env: { PATH: '/usr/bin:/bin', HOME: '/Users/dev' } });
    expect(h.uc.listRunningCommands(h.ctx)).toEqual([expect.objectContaining({ runId: result.runId, commandId: 'app_run' })]);
    const runs = await h.uc.listRuns(h.ctx.projectId);
    expect(runs[0]).toMatchObject({ commandId: 'app_run', status: 'running' });
  });

  it('take only declared keys, and the agent reads new output from an offset', async () => {
    const h = await setup();
    const { result, process } = await started(h);
    const bad = await h.uc.sendCommandInput(h.ctx, result.runId, 'x');
    expect(!bad.ok && bad.error.message).toMatch(/must be one of: r \(hot reload\), q \(quit\)/);
    const sent = await h.uc.sendCommandInput(h.ctx, result.runId, 'r');
    if (!sent.ok) throw new Error(sent.error.message);
    expect(process?.written).toEqual(['r']);
    process?.emit('Reloaded 3 of 812 libraries in 412ms.\n');
    const log = await h.uc.getCommandLog(h.ctx, result.runId, 'stdout', sent.value.outputOffset, 10_000);
    expect(log.ok && log.value).toMatchObject({ status: 'running' });
    expect(log.ok && log.value.text).toMatch(/sent r: hot reload[\s\S]*Reloaded 3 of 812 libraries/);
  });

  it('belong to their worktree: another sandbox cannot drive or stop them', async () => {
    const h = await setup();
    const { result } = await started(h);
    const other = { projectId: h.ctx.projectId, worktreeId: 'wt_other' };
    expect((await h.uc.sendCommandInput(other, result.runId, 'r')).ok).toBe(false);
    expect((await h.uc.stopCommand(other, result.runId)).ok).toBe(false);
    expect(h.uc.listRunningCommands(other)).toEqual([]);
  });

  it('stop on request; the audit log keeps the output and who stopped it', async () => {
    const h = await setup();
    const { result, process } = await started(h);
    const stopped = await h.uc.stopCommand(h.ctx, result.runId);
    expect(stopped.ok).toBe(true);
    expect(process?.stopped).toBe(true);
    expect(h.uc.listRunningCommands(h.ctx)).toEqual([]);
    const run = (await h.uc.listRuns(h.ctx.projectId))[0];
    expect(run).toMatchObject({ status: 'finished', error: 'stopped by the agent' });
    expect(run?.stdout).toMatch(/Flutter run key commands/);
  });

  it('report a start that ends before it is ready, and a program that is not on the PATH', async () => {
    const h = await setup();
    h.supervisor.onStart = (p) => {
      p.emit('No supported devices connected.\n');
      p.exit(1);
    };
    const r = await h.uc.runCommand(h.ctx, 'app_run', { device: 'none' });
    expect(r.ok && r.value).toMatchObject({ status: 'finished', ready: false, exitCode: 1 });
    h.supervisor.onStart = (p) => {
      p.emit('spawn flutter ENOENT\n');
      p.exit(127);
    };
    await h.uc.runCommand(h.ctx, 'app_run', { device: 'none' });
    const run = (await h.uc.listRuns(h.ctx.projectId))[0];
    expect(run).toMatchObject({ status: 'failed', error: expect.stringMatching(/flutter was not found on HostBridge's PATH/) });
  });

  it('without a ready pattern, return shortly after starting', async () => {
    const h = await setup();
    const pending = h.uc.runCommand(h.ctx, 'watch', {});
    await new Promise((r) => setTimeout(r, 0));
    h.timers.fire(1500);
    const r = await pending;
    expect(r.ok && r.value).toMatchObject({ kind: 'background', status: 'running', ready: true });
  });

  it('stop at their maximum duration, and at most three run per worktree', async () => {
    const h = await setup();
    for (let i = 0; i < 3; i++) await started(h);
    const fourth = await h.uc.runCommand(h.ctx, 'app_run', { device: 'iphone-16' });
    expect(!fourth.ok && fourth.error.message).toMatch(/3 background commands already run/);
    h.timers.fire(3_600_000);
    await new Promise((r) => setTimeout(r, 0));
    expect(h.uc.listRunningCommands(h.ctx)).toEqual([]);
    const runs = await h.uc.listRuns(h.ctx.projectId);
    expect(runs.filter((x) => x.error?.includes('maximum duration'))).toHaveLength(3);
  });

  it('stop with their sandbox, and do not block deleting the worktree', async () => {
    const h = harness();
    h.git.addRepo('/Users/dev/shop', ['main']);
    const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await h.tasks.idle();
    if (!added.ok) throw new Error(added.error.message);
    await h.uc.installPaletteFile(added.value.id, tools);
    const wt = await h.uc.createWorktree(added.value.id, 'feature/x');
    if (!wt.ok) throw new Error(wt.error.message);
    await h.tasks.idle();
    const ctx = { projectId: added.value.id, worktreeId: wt.value.id };
    h.git.inspection = { ...h.git.inspection, uncommitted: [], untracked: [], unpushed: 0 };
    h.supervisor.onStart = (p) => p.emit('Flutter run key commands.\n');
    expect((await h.uc.runCommand(ctx, 'app_run', { device: 'a' })).ok).toBe(true);
    await h.uc.stopSandbox(ctx.worktreeId);
    expect(h.uc.listRunningCommands(ctx)).toEqual([]);
    await h.uc.startSandbox(ctx.worktreeId);
    await h.tasks.idle();
    expect((await h.uc.runCommand(ctx, 'app_run', { device: 'a' })).ok).toBe(true);
    const deleted = await h.uc.deleteWorktree(ctx.worktreeId, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: false });
    expect(deleted.ok).toBe(true);
    expect(h.supervisor.started.every((p) => p.stopped)).toBe(true);
  });

  it('left running by a daemon restart are marked failed on start', async () => {
    const h = await setup();
    await started(h);
    // A new daemon: same storage, nothing running any more.
    await h.uc.recoverInterrupted();
    const run = (await h.uc.listRuns(h.ctx.projectId))[0];
    expect(run).toMatchObject({ status: 'failed', error: expect.stringMatching(/HostBridge restarted/) });
  });
});

describe('commands the user starts', () => {
  it('run without asking, are audited as the user, and the user can drive and stop a background one', async () => {
    const h = await setup();
    h.supervisor.onStart = (p) => p.emit('Flutter run key commands.\n');
    const r = await h.uc.runCommandAsUser(h.ctx.worktreeId, 'app_run', { device: 'iphone-16' });
    if (!r.ok) throw new Error(r.error.message);
    expect(await h.uc.listPendingApprovals()).toEqual([]);
    const runId = r.value.runId;
    expect(h.uc.listProjectRunningCommands(h.ctx.projectId).map((x) => x.runId)).toEqual([runId]);
    expect((await h.uc.sendCommandInput(null, runId, 'r')).ok).toBe(true);
    expect(h.uc.readRunningOutput(runId, 0, 10_000)?.text).toMatch(/sent r: hot reload \(by the user\)/);
    expect((await h.uc.stopCommand(null, runId)).ok).toBe(true);
    expect((await h.uc.listRuns(h.ctx.projectId))[0]).toMatchObject({ decision: 'user', error: 'stopped by the user' });
  });
});
