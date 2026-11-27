import {
  type ClaudeCredential,
  type ClaudeLoginStatus,
  guessClaudeLoginKind,
  SetClaudeLoginInput,
  StoredClaudeLogin,
} from '../domain/claude-login';
import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import type { AgentContext } from './commands';
import type { CoreDeps } from './deps';

export const CLAUDE_LOGIN_SECRET = 'claude-login';

/** One Claude login on the host, shared by every sandbox (design: *Claude login*). */
export function claudeLoginUseCases(deps: CoreDeps) {
  const read = async (): Promise<StoredClaudeLogin | null> => {
    const raw = await deps.secrets.get(CLAUDE_LOGIN_SECRET);
    if (!raw) return null;
    try {
      const parsed = StoredClaudeLogin.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };

  return {
    async getClaudeLogin(): Promise<ClaudeLoginStatus> {
      const login = await read();
      return login
        ? { configured: true, kind: login.kind, setAt: login.setAt, hint: login.secret.slice(-4) }
        : { configured: false, kind: null, setAt: null, hint: null };
    },

    async setClaudeLogin(input: unknown): Promise<Result<ClaudeLoginStatus, DomainError>> {
      const parsed = SetClaudeLoginInput.safeParse(input);
      if (!parsed.success) {
        return err(errors.invalidArguments(parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))));
      }
      const { secret } = parsed.data;
      const kind = parsed.data.kind ?? guessClaudeLoginKind(secret);
      if (!kind) {
        return err(errors.invalidArguments([{ path: 'kind', message: 'Unknown token format; choose OAuth token or API key' }]));
      }
      const login: StoredClaudeLogin = { kind, secret, setAt: deps.clock.now().toISOString() };
      await deps.secrets.set(CLAUDE_LOGIN_SECRET, JSON.stringify(login));
      deps.events.publish({ type: 'ClaudeLoginChanged', configured: true, at: login.setAt });
      return ok({ configured: true, kind, setAt: login.setAt, hint: secret.slice(-4) });
    },

    async clearClaudeLogin(): Promise<void> {
      await deps.secrets.delete(CLAUDE_LOGIN_SECRET);
      deps.events.publish({ type: 'ClaudeLoginChanged', configured: false, at: deps.clock.now().toISOString() });
    },

    /** Per project: false makes its sandboxes ask for their own login again. */
    async setSharedClaudeLogin(projectId: string, enabled: boolean): Promise<Result<{ sharedClaudeLogin: boolean }, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      await deps.projects.save({ ...project, sharedClaudeLogin: enabled });
      deps.events.publish({ type: 'ProjectConfigChanged', at: deps.clock.now().toISOString(), projectId });
      return ok({ sharedClaudeLogin: enabled });
    },

    /** Called only for a request that arrived on this worktree's relay channel. */
    async claudeCredentialFor(ctx: AgentContext): Promise<ClaudeCredential | null> {
      const project = await deps.projects.get(ctx.projectId);
      if (!project?.sharedClaudeLogin) return null;
      const login = await read();
      if (!login) return null;
      deps.events.publish({
        type: 'ClaudeCredentialIssued',
        at: deps.clock.now().toISOString(),
        projectId: ctx.projectId,
        worktreeId: ctx.worktreeId,
      });
      return { kind: login.kind, secret: login.secret };
    },
  };
}
