import { describe, expect, it } from 'vitest';
import { harness } from './harness';

describe('addProject', () => {
  it('stores the project, provisions an isolated sandbox and ends ready', async () => {
    const { uc, tasks, provider, events } = harness();
    const added = await uc.addProject({ name: 'Shop App', hostPath: '/Users/dev/shop' });
    if (!added.ok) throw new Error(added.error.message);
    expect(added.value).toMatchObject({ name: 'Shop App', slug: 'shop-app', hostPath: '/Users/dev/shop', defaultMode: 'mounted' });
    expect(added.value.worktrees[0]?.state).toBe('creating');

    await tasks.idle();
    const view = await uc.getProject(added.value.id);
    if (!view.ok) throw new Error(view.error.message);
    const wt = view.value.worktrees[0];
    expect(wt?.state).toBe('ready');
    expect(wt?.completedSteps).toEqual(['sandbox.create', 'sandbox.start', 'sandbox.verify', 'sandbox.bootstrap']);
    expect(wt?.sandbox?.ref.name).toBe('hb-shop-app');
    expect(wt?.sandbox?.isolation?.ok).toBe(true);
    expect(wt?.sandbox?.isolation?.hostMounts).toEqual(['/workspace']);

    const machine = [...provider.machines.values()][0];
    expect(machine?.mounts).toEqual([{ hostPath: '/Users/dev/shop', guestPath: '/workspace' }]);
    expect(events.map((e) => e.type)).toEqual([
      'ProjectAdded',
      'WorktreeStateChanged',
      'SandboxCreated',
      'SandboxStateChanged',
      'SandboxIsolationChecked',
      'SandboxStateChanged',
      'WorktreeStateChanged',
    ]);
  });

  it('uses the canonical folder path', async () => {
    const { uc } = harness({ folders: { '/Users/dev/link': '/Users/dev/real' } });
    const added = await uc.addProject({ name: 'x', hostPath: '/Users/dev/link' });
    expect(added.ok && added.value.hostPath).toBe('/Users/dev/real');
  });

  it('rejects invalid input', async () => {
    const { uc } = harness();
    const r = await uc.addProject({ name: '', hostPath: 'relative/path' });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('InvalidArguments');
      expect(r.error.message).toMatch(/name/);
      expect(r.error.message).toMatch(/absolute/);
    }
  });

  it('rejects a missing folder', async () => {
    const { uc } = harness();
    const r = await uc.addProject({ name: 'x', hostPath: '/Users/dev/nope' });
    expect(!r.ok && r.error.code).toBe('FolderNotFound');
  });

  it.each([
    ['/Users/dev', /home folder/],
    ['/Users', /contains your home/],
    ['/', /root/],
    ['/Users/dev/.ssh', /hidden/],
    ['/Users/dev/Library/Keychains', /Library/],
    ['/etc', /system/],
  ])('refuses to share %s', async (path, reason) => {
    const { uc } = harness({ folders: { [path]: true } });
    const r = await uc.addProject({ name: 'x', hostPath: path });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe('FolderNotAllowed');
      expect(r.error.message).toMatch(reason);
    }
  });

  it('rejects the same folder twice, and nested folders', async () => {
    const { uc, tasks } = harness({ folders: { '/Users/dev/shop': true, '/Users/dev/shop/web': true } });
    await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    const again = await uc.addProject({ name: 'shop2', hostPath: '/Users/dev/shop' });
    const nested = await uc.addProject({ name: 'web', hostPath: '/Users/dev/shop/web' });
    expect(!again.ok && again.error.code).toBe('ProjectAlreadyExists');
    expect(!nested.ok && nested.error.code).toBe('ProjectAlreadyExists');
  });

  it('gives each project a unique slug and avoids existing sandbox names', async () => {
    const { uc, tasks, provider } = harness();
    await provider.create({ name: 'hb-shop', image: 'ubuntu', mounts: [], isolateNetwork: true });
    const a = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    const b = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/blog' });
    await tasks.idle();
    expect(a.ok && a.value.slug).toBe('shop-2');
    expect(b.ok && b.value.slug).toBe('shop-3');
  });

  it('refuses mounted mode on a provider without exclusive mounts', async () => {
    const { uc } = harness({ provider: { exclusiveMounts: false } });
    const r = await uc.addProject({ name: 'x', hostPath: '/Users/dev/shop' });
    expect(!r.ok && r.error.code).toBe('ProviderNotIsolating');
  });

  it('reports an unavailable provider', async () => {
    const { uc } = harness({ provider: { available: false } });
    const r = await uc.addProject({ name: 'x', hostPath: '/Users/dev/shop' });
    expect(!r.ok && r.error.code).toBe('ProviderUnavailable');
  });
});

describe('provisioning failures', () => {
  it('a failing step leaves the worktree failed with the completed steps recorded', async () => {
    const { uc, tasks } = harness({ provider: { failOnce: { start: 'boot error' } } });
    const added = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    const view = added.ok ? await uc.getProject(added.value.id) : null;
    const wt = view?.ok ? view.value.worktrees[0] : undefined;
    expect(wt?.state).toBe('failed');
    expect(wt?.completedSteps).toEqual(['sandbox.create']);
    expect(wt?.lastError).toBe('sandbox.start failed: boot error');
  });

  it('retry re-runs the idempotent sequence and reuses the created sandbox', async () => {
    const { uc, tasks, provider } = harness({ provider: { failOnce: { start: 'boot error' } } });
    const added = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    if (!added.ok) throw new Error();
    const wtId = added.value.worktrees[0]?.id ?? '';

    const retried = await uc.retryWorktree(wtId);
    expect(retried.ok && retried.value.state).toBe('creating');
    await tasks.idle();

    const view = await uc.getProject(added.value.id);
    expect(view.ok && view.value.worktrees[0]?.state).toBe('ready');
    expect(provider.calls.filter((c) => c.startsWith('create'))).toHaveLength(1);
  });

  it('retry is refused unless the worktree failed', async () => {
    const { uc, tasks } = harness();
    const added = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    const r = await uc.retryWorktree(added.ok ? (added.value.worktrees[0]?.id ?? '') : '');
    expect(!r.ok && r.error.code).toBe('WorktreeBusy');
  });

  it('a sandbox that sees more than /workspace is stopped and marked failed', async () => {
    const { uc, tasks, provider } = harness({ provider: { leakMounts: ['/mnt/mac'] } });
    const added = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    const view = added.ok ? await uc.getProject(added.value.id) : null;
    const wt = view?.ok ? view.value.worktrees[0] : undefined;
    expect(wt?.state).toBe('failed');
    expect(wt?.lastError).toMatch(/Other host folders are mounted: \/mnt\/mac/);
    expect(wt?.sandbox?.isolation?.ok).toBe(false);
    expect(provider.calls.at(-1)).toBe('stop hb-shop');
    expect(await provider.status(wt?.sandbox?.ref ?? { providerId: '', id: '', name: '' })).toBe('stopped');
  });

  it('a sandbox that can run host commands fails verification', async () => {
    const { uc, tasks } = harness({ provider: { hostCommands: true } });
    const added = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    const view = added.ok ? await uc.getProject(added.value.id) : null;
    expect(view?.ok && view.value.worktrees[0]?.lastError).toMatch(/mac/);
  });

  it('never adopts an unmanaged sandbox with the same name', async () => {
    const { uc, tasks, provider, deps } = harness({ provider: { failOnce: { start: 'boom' } } });
    const added = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    if (!added.ok) throw new Error();
    // Simulate a lost record: the machine exists but HostBridge forgot it.
    const wtId = added.value.worktrees[0]?.id ?? '';
    const sbx = await deps.sandboxes.get((await deps.worktrees.get(wtId))?.sandboxId ?? '');
    if (sbx) await deps.sandboxes.delete(sbx.id);
    await uc.retryWorktree(wtId);
    await tasks.idle();
    const view = await uc.getProject(added.value.id);
    expect(view.ok && view.value.worktrees[0]?.lastError).toMatch(/not managed by this project/);
    expect(provider.machines.size).toBe(1);
  });
});
