import { z } from 'zod';
import { errors, type DomainError } from '../../domain/errors';
import type { FeatureHealth } from '../../domain/host-feature';
import type { Project } from '../../domain/project';
import { err, ok, type Result } from '../../domain/result';
import type { GitHubRepo, PullRequest, PullRequestCheck, PullRequestPort } from '../../ports/pull-requests';
import type { CoreDeps } from '../../usecases/deps';
import { REMOTE } from '../git/git-common';
import { defineTool, type FeatureScope, type HostFeature } from '../host-feature';
import { parseGitHubRemote, repoSlug } from './github-remote';

const ID = 'pull-requests';
const MAX_TEXT = 4000;
const MAX_ITEMS = 50;

const clip = (s: string, n = MAX_TEXT) => (s.length > n ? `${s.slice(0, n)}…` : s);

const CreateInput = z
  .object({
    title: z.string().trim().min(1).max(256).describe('Pull request title'),
    body: z.string().max(20_000).default('').describe('Description (Markdown)'),
    draft: z.boolean().default(true).describe('Open as a draft (default)'),
  })
  .strict();
const CommentInput = z.object({ body: z.string().trim().min(1).max(20_000).describe('Comment (Markdown)') }).strict();
const NoInput = z.object({}).strict();

/** What goes back to the sandbox: text and links, size-capped, never a token. */
function forAgent(pr: PullRequest) {
  return {
    ...pr,
    reviews: pr.reviews.slice(-MAX_ITEMS).map((r) => ({ ...r, body: clip(r.body) })),
    comments: pr.comments.slice(-MAX_ITEMS).map((c) => ({ ...c, body: clip(c.body) })),
  };
}

/**
 * GitHub pull requests of the worktree's own branch, with the user's `gh`
 * login on the Mac. The repository comes from the project's `origin`, the head
 * from the worktree: the agent cannot name another repository, branch or pull
 * request. No merge, close, labels or reviewers.
 */
export function createPullRequestsFeature(deps: CoreDeps): HostFeature {
  const unavailable = (message: string) => err(errors.featureUnavailable(ID, message));

  async function repoOf(project: Project): Promise<Result<GitHubRepo, DomainError>> {
    let url: string;
    try {
      url = await deps.git.remoteUrl(project.hostPath, REMOTE);
    } catch (e) {
      return unavailable(`the project's ${REMOTE} cannot be used: ${e instanceof Error ? e.message : String(e)}`);
    }
    const repo = parseGitHubRemote(url, deps.settings.githubHosts);
    return repo ? ok(withAccount(repo, project)) : unavailable(`${REMOTE} (${url}) is not a repository on ${deps.settings.githubHosts.join(' or ')}`);
  }

  /** The port, the repository and the branch, or why pull requests cannot be used here. */
  async function context(scope: FeatureScope): Promise<Result<{ port: PullRequestPort; repo: GitHubRepo; branch: string }, DomainError>> {
    const port = deps.pullRequests;
    if (!port) return unavailable('pull requests are not available in this HostBridge');
    const branch = scope.worktree.branch;
    if (!branch) return unavailable('the main folder has no branch of its own');
    const repo = await repoOf(scope.project);
    return repo.ok ? ok({ port, repo: repo.value, branch }) : repo;
  }

  async function baseOf(scope: FeatureScope): Promise<string> {
    return scope.worktree.baseBranch?.branch ?? (await deps.git.repoInfo(scope.project.hostPath))?.defaultBranch ?? 'main';
  }

  async function current(scope: FeatureScope): Promise<Result<{ pr: PullRequest; port: PullRequestPort; repo: GitHubRepo }, DomainError>> {
    const c = await context(scope);
    if (!c.ok) return c;
    const pr = await c.value.port.findForBranch(c.value.repo, c.value.branch);
    if (!pr) return err(errors.invalidArguments([{ path: 'branch', message: `${c.value.branch} has no pull request yet; open one with pr_create` }]));
    return ok({ pr, port: c.value.port, repo: c.value.repo });
  }

  const forBranch = (worktree: FeatureScope['worktree']) => worktree.branch !== null;
  const repoArg = async (scope: FeatureScope) => {
    const r = await repoOf(scope.project);
    return r.ok ? repoSlug(r.value) : '?';
  };

  return {
    id: ID,
    name: 'Pull requests (GitHub)',
    description:
      "Open and follow the pull request of the worktree's own branch with your GitHub login on this Mac (`gh`). The sandbox never gets a token. No merge, close, labels or reviewers.",
    modes: ['mounted', 'isolated'],
    enabledByDefault: true,
    async health(project: Project): Promise<FeatureHealth> {
      if (!deps.pullRequests) return { ok: false, detail: 'Not available in this HostBridge' };
      const repo = await repoOf(project);
      if (!repo.ok) return { ok: false, detail: repo.error.message };
      return deps.pullRequests.health(repo.value.host, repo.value.account);
    },
    tools: [
      defineTool<z.infer<typeof CreateInput>, { created: boolean; pullRequest: ReturnType<typeof forAgent> }>({
        name: 'pr_create',
        description:
          "Open a pull request for this worktree's branch on GitHub (push it with git_push first). Base: the branch the worktree started from, else the default branch. Opens a draft unless draft is false. Waits for the user to approve. If the branch already has an open pull request, returns that one.",
        input: CreateInput,
        defaultApproval: 'ask',
        appliesTo: forBranch,
        async describe(scope, input) {
          const head = scope.worktree.branch ?? '';
          const base = await baseOf(scope);
          return {
            argv: ['gh', 'pr', 'create', '--repo', await repoArg(scope), '--head', head, '--base', base, '--title', input.title, ...(input.draft ? ['--draft'] : [])],
            summary: `Open a ${input.draft ? 'draft ' : ''}pull request ${head} → ${base}: “${input.title}”${input.body ? `\n\n${clip(input.body, 1500)}` : ''}`,
          };
        },
        async run(scope, input) {
          const c = await context(scope);
          if (!c.ok) return c;
          const { port, repo, branch } = c.value;
          const pushed = (await deps.git.listBranches(scope.project.hostPath)).remote.some((r) => r.remote === REMOTE && r.branch === branch);
          if (!pushed) return err(errors.invalidArguments([{ path: 'branch', message: `${branch} is not on ${REMOTE} yet; push it with git_push first` }]));
          const existing = await port.findForBranch(repo, branch);
          if (existing?.state === 'open') return ok({ created: false, pullRequest: forAgent(existing) });
          const pr = await port.create(repo, { head: branch, base: await baseOf(scope), title: input.title, body: input.body, draft: input.draft });
          return ok({ created: true, pullRequest: forAgent(pr) });
        },
        report: (r) => `${r.created ? 'opened' : 'already open:'} #${r.pullRequest.number} ${r.pullRequest.url}`,
      }),
      defineTool<z.infer<typeof NoInput>, ReturnType<typeof forAgent>>({
        name: 'pr_view',
        description: "Show this branch's pull request: number, URL, state, draft, review decision, reviews and comments.",
        input: NoInput,
        defaultApproval: 'auto',
        appliesTo: forBranch,
        describe: async (scope) => ({ argv: ['gh', 'pr', 'view', scope.worktree.branch ?? '', '--repo', await repoArg(scope)], summary: 'Show the pull request' }),
        async run(scope) {
          const c = await current(scope);
          return c.ok ? ok(forAgent(c.value.pr)) : c;
        },
        report: (pr) => `#${pr.number} ${pr.state}${pr.draft ? ' (draft)' : ''} ${pr.url}`,
      }),
      defineTool<z.infer<typeof NoInput>, { pullRequest: number; checks: PullRequestCheck[] }>({
        name: 'pr_checks',
        description: "CI checks of this branch's pull request: name, result (pass, fail, pending, …) and a link to the log.",
        input: NoInput,
        defaultApproval: 'auto',
        appliesTo: forBranch,
        describe: async (scope) => ({ argv: ['gh', 'pr', 'checks', scope.worktree.branch ?? '', '--repo', await repoArg(scope)], summary: 'Show the CI checks' }),
        async run(scope) {
          const c = await current(scope);
          if (!c.ok) return c;
          const checks = await c.value.port.checks(c.value.repo, c.value.pr.number);
          return ok({ pullRequest: c.value.pr.number, checks: checks.slice(0, MAX_ITEMS) });
        },
        report: (r) => {
          const count = (b: string) => r.checks.filter((c) => c.bucket === b).length;
          return `#${r.pullRequest}: ${count('pass')} passed, ${count('fail')} failed, ${count('pending')} pending`;
        },
      }),
      defineTool<z.infer<typeof CommentInput>, { pullRequest: number; url: string }>({
        name: 'pr_comment',
        description: "Add a comment to this branch's pull request. Waits for the user to approve.",
        input: CommentInput,
        defaultApproval: 'ask',
        appliesTo: forBranch,
        describe: async (scope, input) => ({
          argv: ['gh', 'pr', 'comment', scope.worktree.branch ?? '', '--repo', await repoArg(scope)],
          summary: `Comment on the pull request:\n\n${clip(input.body, 1500)}`,
        }),
        async run(scope, input) {
          const c = await current(scope);
          if (!c.ok) return c;
          await c.value.port.comment(c.value.repo, c.value.pr.number, input.body);
          return ok({ pullRequest: c.value.pr.number, url: c.value.pr.url });
        },
        report: (r) => `commented on #${r.pullRequest}`,
      }),
    ],
  };
}

/** For the worktree card: the branch's pull request, without auditing a read the user made. */
export async function pullRequestOf(deps: CoreDeps, scope: FeatureScope): Promise<PullRequest | null> {
  const port = deps.pullRequests;
  if (!port || !scope.worktree.branch) return null;
  const url = await deps.git.remoteUrl(scope.project.hostPath, REMOTE).catch(() => null);
  const repo = url ? parseGitHubRemote(url, deps.settings.githubHosts) : null;
  return repo ? port.findForBranch(withAccount(repo, scope.project), scope.worktree.branch) : null;
}

/** The project's `gh` account, when it picked one. */
function withAccount(repo: GitHubRepo, project: Project): GitHubRepo {
  return project.gitAuth.kind === 'gh' ? { ...repo, account: project.gitAuth.account } : repo;
}
