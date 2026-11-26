import { describe, expect, it } from 'vitest';
import { harness } from './harness';

async function readyProject() {
  const h = harness();
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  const worktreeId = added.value.worktrees[0]?.id ?? '';
  return { ...h, projectId: added.value.id, worktreeId };
}

describe('verifyIsolation', () => {
  it('re-checks a ready sandbox', async () => {
    const { uc, worktreeId } = await readyProject();
    const r = await uc.verifyIsolation(worktreeId);
    expect(r.ok && r.value.ok).toBe(true);
  });

  it('takes a sandbox out of service when it is no longer isolated', async () => {
    const { uc, provider, worktreeId, projectId } = await readyProject();
    const machine = [...provider.machines.values()][0];
    machine?.mounts.push({ hostPath: '/Users/dev', guestPath: '/home/dev/mac' });
    const r = await uc.verifyIsolation(worktreeId);
    expect(r.ok && r.value.ok).toBe(false);
    const view = await uc.getProject(projectId);
    expect(view.ok && view.value.worktrees[0]?.state).toBe('failed');
    expect(machine?.running).toBe(false);
  });

  it('reports a stopped sandbox', async () => {
    const { uc, provider, worktreeId } = await readyProject();
    const ref = [...provider.machines.values()][0]?.ref;
    if (ref) await provider.stop(ref);
    const r = await uc.verifyIsolation(worktreeId);
    expect(!r.ok && r.error.code).toBe('SandboxNotRunning');
  });
});

describe('removeProject', () => {
  it('removes the sandbox and all records but never the folder', async () => {
    const { uc, provider, projectId, events } = await readyProject();
    const r = await uc.removeProject(projectId);
    expect(r.ok).toBe(true);
    expect(provider.machines.size).toBe(0);
    expect(await uc.listProjects()).toEqual([]);
    expect(events.at(-1)?.type).toBe('ProjectRemoved');
  });

  it('leaves the worktree failed when removing the sandbox fails, and can be repeated', async () => {
    const { uc, provider, projectId } = await readyProject();
    provider.options.failOnce = { remove: 'machine busy' };
    const first = await uc.removeProject(projectId);
    expect(!first.ok && first.error.message).toMatch(/machine busy/);
    const view = await uc.getProject(projectId);
    expect(view.ok && view.value.worktrees[0]?.state).toBe('failed');
    expect((await uc.removeProject(projectId)).ok).toBe(true);
  });

  it('is refused while provisioning', async () => {
    const h = harness();
    const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    const r = await h.uc.removeProject(added.ok ? added.value.id : '');
    expect(!r.ok && r.error.code).toBe('WorktreeBusy');
    await h.tasks.idle();
  });
});

describe('recoverInterrupted', () => {
  it('marks worktrees stuck in creating as failed', async () => {
    const h = harness();
    await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    // the daemon "crashed" before the background task ran
    expect(await h.uc.recoverInterrupted()).toBe(1);
    const [p] = await h.uc.listProjects();
    expect(p?.worktrees[0]?.state).toBe('failed');
    expect(p?.worktrees[0]?.lastError).toMatch(/Interrupted/);
    await h.tasks.idle();
  });
});
