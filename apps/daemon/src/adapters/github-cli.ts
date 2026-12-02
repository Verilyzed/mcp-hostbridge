import type { FeatureHealth, GitHubRepo, NewPullRequest, ProcessRunner, PullRequest, PullRequestCheck, PullRequestPort } from '@hostbridge/core';
import { z } from 'zod';

const Author = z.object({ login: z.string() }).nullable().catch(null);
const Pr = z.object({
  number: z.number().int().positive(),
  url: z.string().url(),
  title: z.string(),
  state: z.enum(['OPEN', 'CLOSED', 'MERGED']),
  isDraft: z.boolean(),
  baseRefName: z.string(),
  headRefName: z.string(),
  reviewDecision: z.string().nullable().catch(null),
  reviews: z.array(z.object({ author: Author, state: z.string(), body: z.string() })).catch([]),
  comments: z.array(z.object({ author: Author, body: z.string() })).catch([]),
});
const PrList = z.array(
  z.object({
    number: z.number().int().positive(),
    isCrossRepository: z.boolean(),
    headRepositoryOwner: z.object({ login: z.string() }).nullable().catch(null),
  }),
);
/** Pull requests looked at per branch: same-name branches in forks also match `--head`. */
const LIST_LIMIT = 50;
const Checks = z.array(z.object({ name: z.string(), state: z.string(), bucket: z.string(), link: z.string().nullable().catch(null) }));
const VIEW_FIELDS = 'number,url,title,state,isDraft,baseRefName,headRefName,reviewDecision,reviews,comments';

/**
 * PullRequestPort with the GitHub CLI and the user's own `gh auth` login. Every
 * argv is built here (no shell); text goes in on stdin; output is parsed and
 * checked. `gh` runs in an empty HostBridge folder, never in a repository, so
 * nothing a repository configures is read.
 */
export class GhPullRequests implements PullRequestPort {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly env: Record<string, string>,
    private readonly workdir: string,
    private readonly gh = 'gh',
  ) {}

  async #run(host: string, args: string[], stdin?: string) {
    return this.runner.run([this.gh, ...args], {
      cwd: this.workdir,
      env: { ...this.env, GH_HOST: host, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_SPINNER_DISABLED: '1', NO_COLOR: '1' },
      timeoutMs: 120_000,
      maxOutputBytes: 4 * 1024 * 1024,
      ...(stdin !== undefined ? { stdin } : {}),
    });
  }

  async #json<T>(host: string, args: string[], schema: z.ZodType<T>, stdin?: string): Promise<T> {
    const r = await this.#run(host, args, stdin);
    if (r.exitCode !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed: ${lastLines(r.stderr || r.stdout)}`);
    return parseJson(r.stdout, schema);
  }

  async health(host: string): Promise<FeatureHealth> {
    const r = await this.#run(host, ['auth', 'status', '--hostname', host]);
    if (r.exitCode === 127) return { ok: false, detail: 'The GitHub CLI is not installed: brew install gh, then gh auth login' };
    if (r.exitCode !== 0) return { ok: false, detail: `Not logged in to ${host}: run gh auth login --hostname ${host}` };
    return { ok: true, detail: `gh is logged in to ${host}` };
  }

  /**
   * `--head` matches the branch name in any fork too, so only a pull request
   * whose head is this repository's own branch counts (newest first).
   */
  async findForBranch(repo: GitHubRepo, branch: string): Promise<PullRequest | null> {
    const list = await this.#json(
      repo.host,
      ['pr', 'list', '--repo', slug(repo), '--head', branch, '--state', 'all', '--limit', String(LIST_LIMIT), '--json', 'number,isCrossRepository,headRepositoryOwner'],
      PrList,
    );
    const own = list.find((p) => !p.isCrossRepository && p.headRepositoryOwner?.login.toLowerCase() === repo.owner.toLowerCase());
    return own ? this.#view(repo, own.number) : null;
  }

  async #view(repo: GitHubRepo, number: number): Promise<PullRequest> {
    return toPullRequest(await this.#json(repo.host, ['pr', 'view', String(number), '--repo', slug(repo), '--json', VIEW_FIELDS], Pr));
  }

  async create(repo: GitHubRepo, pr: NewPullRequest): Promise<PullRequest> {
    const args = ['pr', 'create', '--repo', slug(repo), '--head', pr.head, '--base', pr.base, '--title', pr.title, '--body-file', '-', ...(pr.draft ? ['--draft'] : [])];
    const r = await this.#run(repo.host, args, pr.body);
    if (r.exitCode !== 0) throw new Error(`gh pr create failed: ${lastLines(r.stderr || r.stdout)}`);
    const number = /\/pull\/(\d+)/.exec(r.stdout)?.[1];
    if (!number) throw new Error(`gh pr create printed no pull request URL: ${lastLines(r.stdout)}`);
    return this.#view(repo, Number(number));
  }

  async checks(repo: GitHubRepo, number: number): Promise<PullRequestCheck[]> {
    // Exits non-zero while checks fail or are pending, but still prints them.
    const r = await this.#run(repo.host, ['pr', 'checks', String(number), '--repo', slug(repo), '--json', 'name,state,bucket,link']);
    if (/no checks reported/i.test(r.stderr)) return [];
    if (!r.stdout.trim()) throw new Error(`gh pr checks failed: ${lastLines(r.stderr)}`);
    return parseJson(r.stdout, Checks);
  }

  async comment(repo: GitHubRepo, number: number, body: string): Promise<void> {
    const r = await this.#run(repo.host, ['pr', 'comment', String(number), '--repo', slug(repo), '--body-file', '-'], body);
    if (r.exitCode !== 0) throw new Error(`gh pr comment failed: ${lastLines(r.stderr || r.stdout)}`);
  }
}

/** `HOST/OWNER/REPO`, which gh accepts for github.com and GitHub Enterprise alike. */
const slug = (r: GitHubRepo) => `${r.host}/${r.owner}/${r.name}`;
const lastLines = (s: string) => s.trim().split('\n').slice(-3).join(' ').slice(0, 500);

function parseJson<T>(text: string, schema: z.ZodType<T>): T {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('gh printed something that is not JSON');
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success) throw new Error(`gh printed unexpected JSON: ${parsed.error.issues[0]?.message ?? ''}`);
  return parsed.data;
}

function toPullRequest(p: z.infer<typeof Pr>): PullRequest {
  return {
    number: p.number,
    url: p.url,
    title: p.title,
    state: p.state === 'OPEN' ? 'open' : p.state === 'MERGED' ? 'merged' : 'closed',
    draft: p.isDraft,
    base: p.baseRefName,
    head: p.headRefName,
    reviewDecision: p.reviewDecision || null,
    reviews: p.reviews.map((r) => ({ author: r.author?.login ?? 'unknown', state: r.state, body: r.body })),
    comments: p.comments.map((c) => ({ author: c.author?.login ?? 'unknown', body: c.body })),
  };
}
