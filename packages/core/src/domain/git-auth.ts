import { z } from 'zod';

/**
 * How the host authenticates git (fetch, push) and GitHub (pull requests) for
 * one project. Local to this Mac, set by the user in HostBridge: never read
 * from the repository, whose own config the agent can write.
 *
 * - `default`: whatever the Mac's git, ssh and `gh` already do.
 * - `ssh`: this private key for ssh remotes (`IdentitiesOnly`, so no other key is offered).
 * - `gh`: this `gh auth` account for https remotes and pull requests.
 */
export const GitAuth = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('default') }),
  z.object({ kind: z.literal('ssh'), keyPath: z.string().trim().min(1).max(1024) }),
  z.object({ kind: z.literal('gh'), account: z.string().trim().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, 'A GitHub user name: letters, digits and dashes') }),
]);
export type GitAuth = z.infer<typeof GitAuth>;

export const NO_GIT_AUTH: GitAuth = { kind: 'default' };

/** Input of `PUT /api/projects/:id/git-auth`. */
export const SetGitAuthInput = GitAuth;

/** Characters allowed in a key path: it is placed inside a quoted ssh command line. */
export const SSH_KEY_PATH = /^(~\/)?[A-Za-z0-9._\-/ +@=,]+$/;

export type GitAuthCheck = { ok: true; detail: string } | { ok: false; detail: string };
