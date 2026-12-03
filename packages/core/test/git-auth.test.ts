import { describe, expect, it } from 'vitest';
import { harness } from './harness';

const gitAuthOf = async (uc: { getProject(id: string): Promise<{ ok: boolean; value?: unknown }> }, id: string) =>
  ((await uc.getProject(id)).value as { gitAuth: unknown }).gitAuth;

async function project() {
  const h = harness();
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  return { ...h, id: added.value.id };
}

describe('git auth per project', () => {
  it('starts with the host defaults', async () => {
    const { uc, id } = await project();
    expect(await gitAuthOf(uc, id)).toEqual({ kind: 'default' });
  });

  it('saves an ssh key or a gh account and reads them back', async () => {
    const { uc, id } = await project();
    expect(await uc.setGitAuth(id, { kind: 'ssh', keyPath: '~/.ssh/id_work' })).toEqual({ ok: true, value: { gitAuth: { kind: 'ssh', keyPath: '~/.ssh/id_work' } } });
    expect(await gitAuthOf(uc, id)).toEqual({ kind: 'ssh', keyPath: '~/.ssh/id_work' });
    expect((await uc.setGitAuth(id, { kind: 'gh', account: 'octo-cat' })).ok).toBe(true);
    expect((await uc.setGitAuth(id, { kind: 'default' })).ok).toBe(true);
  });

  it.each([
    [{ kind: 'ssh', keyPath: 'id_work' }],
    [{ kind: 'ssh', keyPath: '/Users/dev/../root/.ssh/id' }],
    [{ kind: 'ssh', keyPath: "/Users/dev/.ssh/a'b" }],
    [{ kind: 'ssh', keyPath: '/Users/dev/.ssh/a;rm' }],
    [{ kind: 'gh', account: 'not a user' }],
    [{ kind: 'token', value: 'x' }],
  ])('rejects %j', async (input) => {
    const { uc, id } = await project();
    const r = await uc.setGitAuth(id, input);
    expect(r.ok).toBe(false);
    expect(await gitAuthOf(uc, id)).toEqual({ kind: 'default' });
  });

  it('refuses an unknown project', async () => {
    const { uc } = harness();
    expect((await uc.setGitAuth('prj_nope', { kind: 'default' })).ok).toBe(false);
    expect((await uc.testGitAuth('prj_nope')).ok).toBe(false);
  });

  it('tests the connection with ls-remote and reports failure as a result, not an error', async () => {
    const { uc, id, git } = await project();
    expect(await uc.testGitAuth(id)).toMatchObject({ ok: true, value: { ok: true } });
    expect(git.calls).toContain('ls-remote origin');
    git.checkRemote = async () => {
      throw new Error('git ls-remote failed: Permission denied (publickey)');
    };
    expect(await uc.testGitAuth(id)).toEqual({ ok: true, value: { ok: false, detail: 'git ls-remote failed: Permission denied (publickey)' } });
  });
});
