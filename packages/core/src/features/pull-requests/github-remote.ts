import type { GitHubRepo } from '../../ports/pull-requests';

/** An owner or repository name; `.` and `..` are path tricks, not names. */
const PART = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/**
 * The GitHub repository behind a remote URL, or null when it is not one on an
 * allowed host. Accepts `https://host/owner/repo(.git)`,
 * `ssh://git@host(:port)/owner/repo(.git)` and `git@host:owner/repo(.git)`.
 */
export function parseGitHubRemote(url: string, hosts: readonly string[]): GitHubRepo | null {
  const m =
    /^https:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^ssh:\/\/[^@/]+@([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url) ??
    /^[A-Za-z0-9._-]+@([^/:]+):([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(url);
  if (!m) return null;
  const [, host, owner, name] = m;
  if (!host || !owner || !name) return null;
  const h = host.toLowerCase();
  if (!hosts.map((x) => x.toLowerCase()).includes(h) || !PART.test(owner) || !PART.test(name)) return null;
  return { host: h, owner, name };
}

export const repoSlug = (r: GitHubRepo) => `${r.owner}/${r.name}`;
