import type { GitPort } from '../../ports/git';
import { SerialQueue } from '../../usecases/serial-queue';

/**
 * GitPort methods that write refs or worktree metadata of the repository named
 * by their first argument. git takes a lock per ref, so two at once in one
 * repository (worktrees of a project share it) fail with "cannot lock ref".
 */
const WRITES = [
  'fetchRemote',
  'pushRef',
  'fetchBundle',
  'deleteRefs',
  'deleteRemoteBranch',
  'deleteBranch',
  'worktreeAdd',
  'worktreeRemove',
  'worktreePrune',
] as const satisfies readonly (keyof GitPort)[];

type Write = (typeof WRITES)[number];

/**
 * Decorator: writes to one repository run one at a time, in call order, for
 * every caller (feature tools, seeding, refresh, delete). Reads stay parallel.
 * Applied once, where the adapter is wired.
 */
export function withRepoLocks(git: GitPort): GitPort {
  const queue = new SerialQueue();
  const locked = {} as Pick<GitPort, Write>;
  for (const name of WRITES) {
    const method = git[name] as (repo: string, ...rest: unknown[]) => Promise<unknown>;
    (locked as Record<Write, unknown>)[name] = (repo: string, ...rest: unknown[]) => queue.run(repo, () => method.call(git, repo, ...rest));
  }
  return new Proxy(git, {
    get(target, prop, receiver) {
      if ((WRITES as readonly PropertyKey[]).includes(prop)) return locked[prop as Write];
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
