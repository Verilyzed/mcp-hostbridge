import type { FeatureHealth } from '../domain/host-feature';

/** A repository on GitHub (github.com or a GitHub Enterprise host). */
export interface GitHubRepo {
  host: string;
  owner: string;
  name: string;
  /** The `gh auth` account to use (project setting); absent = gh's active account. */
  account?: string;
}

export interface PullRequest {
  number: number;
  url: string;
  title: string;
  state: 'open' | 'closed' | 'merged';
  draft: boolean;
  base: string;
  head: string;
  /** e.g. APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED; null when none applies. */
  reviewDecision: string | null;
  reviews: { author: string; state: string; body: string }[];
  comments: { author: string; body: string }[];
}

export interface PullRequestCheck {
  name: string;
  /** pass, fail, pending, skipping, cancel */
  bucket: string;
  state: string;
  link: string | null;
}

export interface NewPullRequest {
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

/**
 * Pull requests on GitHub with the user's own login on the Mac (`gh`). Callers
 * pass the repository and branch; the agent never chooses them.
 */
export interface PullRequestPort {
  health(host: string, account?: string): Promise<FeatureHealth>;
  /** The newest pull request whose head is `branch`, or null. */
  findForBranch(repo: GitHubRepo, branch: string): Promise<PullRequest | null>;
  create(repo: GitHubRepo, pr: NewPullRequest): Promise<PullRequest>;
  checks(repo: GitHubRepo, number: number): Promise<PullRequestCheck[]>;
  comment(repo: GitHubRepo, number: number, body: string): Promise<void>;
}
