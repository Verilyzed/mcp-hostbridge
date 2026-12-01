import type { FetchResult, PushResult } from '@hostbridge/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type GitFixture, gitFixture } from './git-fixture';

/** The Git host feature in a mounted worktree: the host's own (hardened) git, no bundles. */
let f: GitFixture;
let worktreeId: string;
let folder: string;

beforeAll(async () => {
  f = await gitFixture();
  const created = await f.ctx.uc.createWorktree(f.projectId, 'feature/mounted');
  if (!created.ok) throw new Error(created.error.message);
  worktreeId = created.value.id;
  folder = created.value.hostPath ?? '';
  await f.ctx.tasks.idle();
});
afterAll(() => f?.ctx.cleanup());

describe('Git feature, mounted worktree (real git)', () => {
  it('pushes the worktree branch after approval and makes it track origin', async () => {
    const head = f.commit(folder, 'mounted.txt');
    const state = await f.ctx.uc.refreshWorktreeGit(worktreeId);
    expect(state.ok && state.value).toMatchObject({ head, upstream: false, unpushed: 1 });

    const pushed = await f.approve(f.ctx.uc.callFeatureTool({ projectId: f.projectId, worktreeId }, 'git_push', {}));
    if (!pushed.ok) throw new Error(pushed.error.message);
    expect((pushed.value as PushResult).sha).toBe(head);
    expect(f.git(f.origin, 'rev-parse', 'refs/heads/feature/mounted')).toBe(head);
    expect(f.git(folder, 'rev-parse', '--abbrev-ref', 'feature/mounted@{upstream}')).toBe('origin/feature/mounted');
    expect((pushed.value as PushResult).git).toMatchObject({ upstream: true, ahead: 0, behind: 0, unpushed: 0 });
  });

  it('fetches into the shared repository, so the worktree sees new origin refs and tags', async () => {
    const theirs = f.otherPushes('feature/mounted', 'theirs.txt', 'v2.0');
    const fetched = await f.ctx.uc.runFeatureTool(worktreeId, 'git_fetch', {});
    if (!fetched.ok) throw new Error(fetched.error.message);
    expect(fetched.value as FetchResult).toMatchObject({ remoteFetched: true, warning: null, git: { behind: 1, ahead: 0 } });
    expect(f.git(folder, 'rev-parse', 'origin/feature/mounted')).toBe(theirs);
    expect(f.git(folder, 'rev-parse', 'v2.0^{commit}')).toBe(theirs);
  });

  it('refuses a push that is not a fast-forward', async () => {
    f.commit(folder, 'diverged.txt');
    const r = await f.ctx.uc.runFeatureTool(worktreeId, 'git_push', {});
    expect(!r.ok && r.error).toMatchObject({ code: 'PushRejected', reason: 'non-fast-forward' });
  });
});
