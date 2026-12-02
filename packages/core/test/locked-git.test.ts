import { describe, expect, it } from 'vitest';
import { withRepoLocks } from '../src';
import { FakeGit } from '../src/testing';

/** A FakeGit whose fetch and push take a tick and record overlaps per repository. */
function slowGit() {
  const git = new FakeGit();
  const busy = new Set<string>();
  const overlaps: string[] = [];
  const order: string[] = [];
  const slow =
    <A extends unknown[], R>(name: string, real: (repo: string, ...rest: A) => Promise<R>) =>
    async (repo: string, ...rest: A): Promise<R> => {
      if (busy.has(repo)) overlaps.push(`${name} ${repo}`);
      busy.add(repo);
      order.push(`${name}:start ${repo}`);
      await new Promise((r) => setTimeout(r, 5));
      try {
        return await real.call(git, repo, ...rest);
      } finally {
        busy.delete(repo);
        order.push(`${name}:end ${repo}`);
      }
    };
  git.fetchRemote = slow('fetch', git.fetchRemote);
  git.pushRef = slow('push', git.pushRef);
  return { git, overlaps, order };
}

describe('withRepoLocks', () => {
  it('runs ref-writing calls on one repository one at a time, in call order', async () => {
    const { git, overlaps, order } = slowGit();
    const locked = withRepoLocks(git);
    await Promise.all([locked.fetchRemote('/repo', 'origin'), locked.pushRef('/repo', 'origin', 'refs/heads/a', 'a'), locked.fetchRemote('/repo', 'origin')]);
    expect(overlaps).toEqual([]);
    expect(order).toEqual(['fetch:start /repo', 'fetch:end /repo', 'push:start /repo', 'push:end /repo', 'fetch:start /repo', 'fetch:end /repo']);
  });

  it('keeps other repositories and reads parallel, and a failure does not block the next call', async () => {
    const { git, overlaps } = slowGit();
    const locked = withRepoLocks(git);
    await Promise.all([locked.fetchRemote('/a', 'origin'), locked.fetchRemote('/b', 'origin')]);
    expect(overlaps).toEqual([]);
    git.fetchFails = 'offline';
    await expect(locked.fetchRemote('/a', 'origin')).rejects.toThrow('offline');
    git.fetchFails = null;
    await expect(locked.fetchRemote('/a', 'origin')).resolves.toBeUndefined();
    expect(await locked.listRefs('/a', 'refs/tags/')).toEqual([]); // reads pass straight through
  });
});
