import { errors, type DomainError } from '../domain/errors';
import { GitAuth, type GitAuthCheck, SSH_KEY_PATH } from '../domain/git-auth';
import { err, ok, type Result } from '../domain/result';
import type { CoreDeps } from './deps';

const REMOTE = 'origin';

/** Per project: which key or `gh` account the host uses for git and GitHub (design: *Git auth per project*). */
export function gitAuthUseCases(deps: CoreDeps) {
  return {
    async setGitAuth(projectId: string, input: unknown): Promise<Result<{ gitAuth: GitAuth }, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      const parsed = GitAuth.safeParse(input);
      if (!parsed.success) {
        return err(errors.invalidArguments(parsed.error.issues.map((i) => ({ path: i.path.join('.') || 'gitAuth', message: i.message }))));
      }
      const gitAuth = parsed.data;
      if (gitAuth.kind === 'ssh') {
        const { keyPath } = gitAuth;
        const problem =
          !(keyPath.startsWith('/') || keyPath.startsWith('~/'))
            ? 'must be an absolute path or start with ~/'
            : !SSH_KEY_PATH.test(keyPath) || keyPath.includes('..')
              ? 'may only contain letters, digits and . _ - / + @ = , and spaces'
              : null;
        if (problem) return err(errors.invalidArguments([{ path: 'keyPath', message: `The key path ${problem}` }]));
      }
      await deps.projects.save({ ...project, gitAuth });
      deps.events.publish({ type: 'ProjectConfigChanged', at: deps.clock.now().toISOString(), projectId });
      return ok({ gitAuth });
    },

    /** `git ls-remote` on `origin` with the project's auth: changes nothing, proves the login works. */
    async testGitAuth(projectId: string): Promise<Result<GitAuthCheck, DomainError>> {
      const project = await deps.projects.get(projectId);
      if (!project) return err(errors.projectNotFound(projectId));
      try {
        await deps.git.checkRemote(project.hostPath, REMOTE);
        return ok({ ok: true, detail: `${REMOTE} is reachable with this login` });
      } catch (e) {
        return ok({ ok: false, detail: e instanceof Error ? e.message : String(e) });
      }
    },
  };
}
