import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import { WORKSPACE_GUEST_PATH } from '../domain/sandbox';
import { sshForwardingProblems } from '../sandbox/ssh-policy';
import type { CoreDeps } from './deps';
import type { WorktreeLookup } from './worktrees';

/** Where VS Code connects for an isolated worktree. */
export interface RemoteEditorTarget {
  worktreeId: string;
  /** The ssh host, e.g. `<machine>@orb`. */
  sshHost: string;
  folder: string;
  /** Opens a new VS Code window on the sandbox folder (`vscode://vscode-remote/…`). */
  uri: string;
  /** The same folder for `vscode.openFolder` (`vscode-remote://…`). */
  folderUri: string;
}

/**
 * VS Code over SSH into isolated sandboxes (they have no folder on the Mac).
 * Before handing out a connection, the Mac's own ssh config is checked to
 * forward nothing back (agent, X11, ports): the sandbox cannot change it.
 * See "Isolated mode follow-ups" in docs/design.md.
 */
export function remoteEditorUseCases(deps: CoreDeps) {
  return {
    async remoteEditor(worktreeId: string): Promise<Result<RemoteEditorTarget, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      if (wt.mode !== 'isolated') return err(errors.editorUnavailable('A mounted worktree has a folder on this Mac: open that one'));
      if (wt.state !== 'ready') return err(errors.worktreeBusy(worktreeId, wt.state));
      if (!deps.editor || !deps.ssh) return err(errors.editorUnavailable(`${deps.provider.id} sandboxes cannot be opened over SSH`));
      const sandbox = await deps.sandboxes.getByWorktree(worktreeId);
      if (!sandbox) return err(errors.worktreeNotFound(worktreeId));
      if ((await deps.provider.status(sandbox.ref).catch(() => 'unknown')) !== 'running') return err(errors.sandboxNotRunning(sandbox.ref.name));

      const sshHost = deps.editor.sshHost(sandbox.ref);
      const problems = sshForwardingProblems(await deps.ssh.effective(sshHost).catch(() => new Map()));
      if (problems.length) {
        return err(errors.editorUnavailable(`Your ssh config would forward into the sandbox (${problems.join('; ')}). Change it for ${sshHost} first.`));
      }
      const authority = `ssh-remote+${sshHost}`;
      return ok({
        worktreeId,
        sshHost,
        folder: WORKSPACE_GUEST_PATH,
        uri: `vscode://vscode-remote/${authority}${WORKSPACE_GUEST_PATH}?windowId=_blank`,
        folderUri: `vscode-remote://${authority}${WORKSPACE_GUEST_PATH}`,
      });
    },

    /** For the VS Code extension in a sandbox window: which worktree this ssh host belongs to. */
    async findWorktreeBySshHost(sshHost: string): Promise<Result<WorktreeLookup, DomainError>> {
      const editor = deps.editor;
      if (!editor) return err(errors.worktreeNotFound(sshHost));
      for (const project of await deps.projects.list()) {
        for (const wt of await deps.worktrees.listByProject(project.id)) {
          const sandbox = await deps.sandboxes.getByWorktree(wt.id);
          if (!sandbox || editor.sshHost(sandbox.ref) !== sshHost) continue;
          return ok({
            projectId: project.id,
            projectName: project.name,
            worktree: { ...wt, sandbox },
            sandboxStatus: await deps.provider.status(sandbox.ref).catch(() => 'unknown' as const),
            // The window's own terminals already run in the sandbox.
            claudeArgv: null,
            guestCwd: WORKSPACE_GUEST_PATH,
          });
        }
      }
      return err(errors.worktreeNotFound(sshHost));
    },
  };
}
