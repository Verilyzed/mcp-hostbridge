import { z } from 'zod';

/** `oauth`: a long-lived token from `claude setup-token` (Pro/Max/Team). `apiKey`: a Console API key. */
export const ClaudeLoginKind = z.enum(['oauth', 'apiKey']);
export type ClaudeLoginKind = z.infer<typeof ClaudeLoginKind>;

/** Token characters only: the value ends up in an environment variable and a Keychain command. */
export const ClaudeSecret = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{20,1000}$/, 'Paste the token or key exactly as printed (letters, digits, - and _ only)');

export const SetClaudeLoginInput = z.object({ kind: ClaudeLoginKind.optional(), secret: ClaudeSecret }).strict();
export type SetClaudeLoginInput = z.input<typeof SetClaudeLoginInput>;

/** What the Keychain item holds. */
export const StoredClaudeLogin = z.object({ kind: ClaudeLoginKind, secret: z.string(), setAt: z.string() });
export type StoredClaudeLogin = z.infer<typeof StoredClaudeLogin>;

/** What the UI may see: never the secret. */
export interface ClaudeLoginStatus {
  configured: boolean;
  kind: ClaudeLoginKind | null;
  setAt: string | null;
  /** Last four characters, to tell tokens apart. */
  hint: string | null;
}

/** Handed to a sandbox over its relay channel. */
export interface ClaudeCredential {
  kind: ClaudeLoginKind;
  secret: string;
}

/** Infers the kind from Anthropic's prefixes; null when the prefix is unknown. */
export function guessClaudeLoginKind(secret: string): ClaudeLoginKind | null {
  if (secret.startsWith('sk-ant-oat')) return 'oauth';
  if (secret.startsWith('sk-ant-api')) return 'apiKey';
  return null;
}

/**
 * A Claude Code model name or alias (`opus`, `sonnet`, `haiku`, `opusplan`,
 * `sonnet[1m]`, or a full id). Safe characters only: it ends up in an
 * environment variable in the sandbox.
 */
export const ClaudeModel = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/, 'A model alias like opus or sonnet, or a full model id');

/** How `claude` starts in sandboxes. `model: null`: Claude Code's own default. */
export const ClaudeSettings = z.object({ model: ClaudeModel.nullable().default(null) }).strict();
export type ClaudeSettings = z.infer<typeof ClaudeSettings>;

/** What a sandbox's `claude` launcher gets over its relay channel. */
export interface ClaudeLaunch {
  credential: ClaudeCredential | null;
  model: string | null;
}
