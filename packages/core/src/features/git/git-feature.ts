import { z } from 'zod';
import type { DomainError } from '../../domain/errors';
import type { Result } from '../../domain/result';
import type { CoreDeps } from '../../usecases/deps';
import { defineTool, type FeatureScope, type HostFeature } from '../host-feature';
import { type FetchResult, openWorkspaceGit, type PushResult, REMOTE, type WorkspaceGit } from './workspace-git';

const NoInput = z.object({}).strict();

/**
 * Git with the user's credentials on the Mac, for both modes: fetch, and push
 * of the worktree's own branch (never forced). The sandbox never gets a
 * credential; in isolated mode it has no other way to reach the remote.
 */
export function createGitFeature(deps: CoreDeps): HostFeature {
  /** The worktree's git, once whatever it lives in is reachable. */
  async function withGit<T>(scope: FeatureScope, fn: (git: WorkspaceGit) => Promise<Result<T, DomainError>>): Promise<Result<T, DomainError>> {
    const git = await openWorkspaceGit(deps, scope);
    return git.ok ? fn(git.value) : git;
  }

  return {
    id: 'git',
    name: 'Git',
    description: `Fetch from ${REMOTE}, and push the worktree's own branch to it, with your git credentials on this Mac. The sandbox never gets them. Pushes are never forced.`,
    modes: ['mounted', 'isolated'],
    enabledByDefault: true,
    tools: [
      defineTool<z.infer<typeof NoInput>, FetchResult>({
        name: 'git_fetch',
        description: `Update ${REMOTE}/* and tags in /workspace from the remote. This sandbox has no git credentials; HostBridge fetches on the user's Mac. Merge or rebase yourself afterwards.`,
        input: NoInput,
        defaultApproval: 'auto',
        appliesTo: () => true,
        describe: async () => ({ argv: ['git', 'fetch', REMOTE, '--prune'], summary: `Fetch from ${REMOTE}` }),
        run: (scope) => withGit(scope, async (git) => ({ ok: true, value: await git.fetch() })),
        report: (r) => `${r.updatedRefs} ref(s) updated${r.warning ? `\n${r.warning}` : ''}`,
      }),
      defineTool<z.infer<typeof NoInput>, PushResult>({
        name: 'git_push',
        description: `Push this worktree's branch (commit first) to ${REMOTE} with the user's credentials. May wait for the user to approve. Only this branch, never forced: if it is rejected, run git_fetch, rebase onto ${REMOTE}/<branch> and push again. Plain \`git push\` cannot reach the remote from here.`,
        input: NoInput,
        defaultApproval: 'ask',
        appliesTo: (worktree) => worktree.branch !== null,
        describe: async ({ worktree }) => {
          const b = worktree.branch ?? '';
          return { argv: ['git', 'push', REMOTE, `${b}:${b}`], summary: `Push ${b} to ${REMOTE} with your git credentials (never forced)` };
        },
        run: (scope) => withGit(scope, (git) => git.push()),
        report: (r) => `pushed ${r.sha.slice(0, 12)} to ${REMOTE}/${r.branch}${r.warning ? `\n${r.warning}` : ''}`,
      }),
    ],
  };
}
