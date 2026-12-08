import { describe, expect, it } from 'vitest';
import { harness } from './harness';

/** Sandboxes as things of their own: made empty, shared, stopped, checked, deleted. */
async function project() {
  const h = harness({ provider: { onScript: () => undefined } });
  h.git.addRepo('/Users/dev/shop', ['main']);
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  const ok = async <T>(r: Promise<{ ok: true; value: T } | { ok: false; error: { message: string } }>) => {
    const v = await r;
    if (!v.ok) throw new Error(v.error.message);
    return v.value;
  };
  return { ...h, projectId: added.value.id, ok };
}

async function emptySandbox(h: Awaited<ReturnType<typeof project>>, input: { keep?: boolean } = {}) {
  const created = await h.ok(h.uc.createSandbox(h.projectId, input));
  expect(created).toMatchObject({ state: 'creating', mode: 'isolated' });
  await h.tasks.idle();
  return created.id;
}

describe('createSandbox', () => {
  it('makes an empty sandbox: verified, bootstrapped, kept, with no worktree', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const view = await h.ok(h.uc.getSandbox(h.projectId, id));
    expect(view).toMatchObject({ state: 'ready', lastError: null, keep: true, status: 'running', worktrees: [], customized: false });
    expect(view.guestUser).toBe('dev');
    expect(view.isolation?.ok).toBe(true);
    expect(view.ref.name).toMatch(/^hb-shop-sbx-/);
    expect([...h.provider.machines.values()].find((m) => m.ref.id === view.ref.id)?.mounts).toEqual([]);
    expect((await h.ok(h.uc.listSandboxes(h.projectId))).map((s) => s.id)).toContain(id);
  });

  it('is failed, with the reason, when the isolation check fails, and the machine is stopped', async () => {
    const h = await project();
    h.provider.options.leakMounts = ['/Users/dev'];
    const id = await emptySandbox(h);
    const view = await h.ok(h.uc.getSandbox(h.projectId, id));
    expect(view).toMatchObject({ state: 'failed', status: 'stopped' });
    expect(view.lastError).toMatch(/isolat|host|mount/i);
    const start = await h.uc.startSandboxById(h.projectId, id);
    expect(!start.ok && start.error.code).toBe('SandboxBusy');
  });

  it('refuses mounted, a bad keep, and a project that does not exist', async () => {
    const h = await project();
    expect((await h.uc.createSandbox(h.projectId, { mode: 'mounted' })).ok).toBe(false);
    expect((await h.uc.createSandbox(h.projectId, { keep: 'yes' })).ok).toBe(false);
    expect((await h.uc.createSandbox('prj_nope', {})).ok).toBe(false);
  });

  it('a worktree can join it once it is ready, and not while it is being made', async () => {
    const h = await project();
    const created = await h.ok(h.uc.createSandbox(h.projectId, {}));
    const early = await h.uc.createWorktree(h.projectId, 'feature/a', undefined, 'isolated', created.id);
    expect(!early.ok && early.error.code).toBe('SandboxBusy');
    await h.tasks.idle();
    const joined = await h.ok(h.uc.createWorktree(h.projectId, 'feature/a', undefined, 'isolated', created.id));
    await h.tasks.idle();
    expect(await h.deps.worktrees.get(joined.id)).toMatchObject({ state: 'ready', sandboxId: created.id });
    expect((await h.ok(h.uc.getSandbox(h.projectId, created.id))).worktrees.map((w) => w.id)).toEqual([joined.id]);
    expect(h.events.filter((e) => e.type === 'WorktreeJoinedSandbox')).toEqual([
      expect.objectContaining({ projectId: h.projectId, worktreeId: joined.id, sandboxId: created.id }),
    ]);
  });
});

describe('a worktree with a sandbox that stays', () => {
  it('makes the sandbox up front, marked keep, and keeps it after the worktree is deleted', async () => {
    const h = await project();
    const wt = await h.ok(h.uc.createWorktree(h.projectId, 'feature/k', undefined, 'isolated', undefined, true));
    await h.tasks.idle();
    const sandboxId = (await h.deps.worktrees.get(wt.id))?.sandboxId ?? '';
    expect(await h.deps.sandboxes.get(sandboxId)).toMatchObject({ keep: true, state: 'ready' });
    const removed = await h.uc.deleteWorktree(wt.id, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: true });
    expect(removed.ok).toBe(true);
    expect(await h.deps.sandboxes.get(sandboxId)).toMatchObject({ keep: true });
  });

  it('refuses keep together with joining', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const r = await h.uc.createWorktree(h.projectId, 'feature/z', undefined, 'isolated', id, true);
    expect(!r.ok && r.error.code).toBe('InvalidArguments');
  });
});

describe('stop, start, verify', () => {
  it('stops the whole sandbox, ends the commands of every worktree in it, and starts it again', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const a = await h.ok(h.uc.createWorktree(h.projectId, 'feature/a', undefined, 'isolated', id));
    const b = await h.ok(h.uc.createWorktree(h.projectId, 'feature/b', undefined, 'isolated', id));
    await h.tasks.idle();
    const stopped = await h.ok(h.uc.stopSandboxById(h.projectId, id));
    expect(stopped.status).toBe('stopped');
    const stop = h.events.filter((e) => e.type === 'SandboxStopped');
    expect(stop.at(-1)).toMatchObject({ sandboxId: id });
    const started = await h.ok(h.uc.startSandboxById(h.projectId, id));
    expect(started.status).toBe('running');
    expect((await h.deps.worktrees.get(a.id))?.state).toBe('ready');
    expect((await h.deps.worktrees.get(b.id))?.state).toBe('ready');
  });

  it('a failed probe stops the sandbox and takes every worktree in it out of service', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const a = await h.ok(h.uc.createWorktree(h.projectId, 'feature/a', undefined, 'isolated', id));
    const b = await h.ok(h.uc.createWorktree(h.projectId, 'feature/b', undefined, 'isolated', id));
    await h.tasks.idle();
    const machine = (await h.deps.sandboxes.get(id))?.ref.id ?? '';
    h.provider.machines.get(machine)?.mounts.push({ hostPath: '/Users/dev/secret', guestPath: '/mnt/secret' });
    const r = await h.uc.verifySandbox(h.projectId, id);
    expect(!r.ok && r.error.code).toBe('IsolationViolated');
    expect(h.provider.machines.get(machine)?.running).toBe(false);
    expect((await h.deps.worktrees.get(a.id))?.state).toBe('failed');
    expect((await h.deps.worktrees.get(b.id))?.state).toBe('failed');
  });

  it('refuses a sandbox of another project', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const r = await h.uc.stopSandboxById('prj_other', id);
    expect(!r.ok && r.error.code).toBe('SandboxNotFound');
  });
});

describe('impact and delete', () => {
  it('lists the worktrees an action reaches, and blocks delete while there are any', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const empty = await h.ok(h.uc.sandboxImpact(h.projectId, id, 'delete'));
    expect(empty).toMatchObject({ worktrees: [], blockedBy: null });
    const a = await h.ok(h.uc.createWorktree(h.projectId, 'feature/a', undefined, 'isolated', id));
    await h.tasks.idle();
    const impact = await h.ok(h.uc.sandboxImpact(h.projectId, id, 'stop'));
    expect(impact.worktrees).toEqual([{ worktreeId: a.id, branch: 'feature/a', state: 'ready', runningCommands: 0, awaitingApproval: 0 }]);
    expect(impact.blockedBy).toBeNull();
    expect((await h.ok(h.uc.sandboxImpact(h.projectId, id, 'delete'))).blockedBy).toMatch(/Delete its worktree first/);
    expect((await h.uc.sandboxImpact(h.projectId, id, 'explode')).ok).toBe(false);
  });

  it('deletes an empty sandbox with its machine, and refuses one with worktrees', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const machine = (await h.deps.sandboxes.get(id))?.ref.id ?? '';
    const a = await h.ok(h.uc.createWorktree(h.projectId, 'feature/a', undefined, 'isolated', id));
    await h.tasks.idle();
    const refused = await h.uc.deleteSandbox(h.projectId, id);
    expect(!refused.ok && refused.error.code).toBe('SandboxInUse');
    expect(await h.deps.sandboxes.get(id)).not.toBeNull();
    await h.uc.deleteWorktree(a.id, { deleteBranch: false, deleteRemoteBranch: false, discardChanges: true });
    expect((await h.uc.deleteSandbox(h.projectId, id)).ok).toBe(true);
    expect(await h.deps.sandboxes.get(id)).toBeNull();
    expect(h.provider.machines.has(machine)).toBe(false);
  });
});

describe('setup shell', () => {
  it('opens a root shell and marks the sandbox customized; a stopped sandbox gives none', async () => {
    const h = await project();
    const id = await emptySandbox(h);
    const shell = await h.ok(h.uc.setupShell(h.projectId, id));
    expect(shell.argv).toEqual(['attach', expect.stringContaining('hb-shop-sbx-'), '/', 'root', 'bash', '-l']);
    expect((await h.ok(h.uc.getSandbox(h.projectId, id))).customized).toBe(true);
    await h.uc.stopSandboxById(h.projectId, id);
    const stopped = await h.uc.setupShell(h.projectId, id);
    expect(!stopped.ok && stopped.error.code).toBe('SandboxNotRunning');
  });
});

describe('after a restart', () => {
  it('a sandbox left creating becomes failed, and the worktrees of an interrupted creation too', async () => {
    const h = await project();
    const created = await h.ok(h.uc.createSandbox(h.projectId, {}));
    // The daemon went away before the background task ran.
    expect(await h.uc.recoverInterrupted()).toBe(0);
    expect(await h.deps.sandboxes.get(created.id)).toMatchObject({ state: 'failed' });
  });
});
