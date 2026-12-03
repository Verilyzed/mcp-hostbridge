import { errors, type DomainError } from '../domain/errors';
import { err, ok, type Result } from '../domain/result';
import { credentialBridgeName, sshForwardingProblems, VSCODE_CREDENTIAL_BRIDGES } from '../sandbox/ssh-policy';
import type { CoreDeps } from './deps';
import type { Project } from '../domain/project';
import type { Sandbox } from '../domain/sandbox';
import type { Worktree } from '../domain/worktree';
import { sandboxOf } from './shared';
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
 * forward nothing back (agent, X11, ports), and VS Code's settings to hand out
 * no git credentials: the sandbox can change neither.
 * See "Isolated mode follow-ups" in docs/design.md.
 */
export function remoteEditorUseCases(deps: CoreDeps) {
  return {
    async remoteEditor(worktreeId: string): Promise<Result<RemoteEditorTarget, DomainError>> {
      const wt = await deps.worktrees.get(worktreeId);
      if (!wt) return err(errors.worktreeNotFound(worktreeId));
      if (wt.mode !== 'isolated') return err(errors.editorUnavailable('A mounted worktree has a folder on this Mac: open that one'));
      if (wt.state !== 'ready') return err(errors.worktreeBusy(worktreeId, wt.state));
      if (!deps.editor || !deps.ssh || !deps.editorSettings) return err(errors.editorUnavailable(`${deps.provider.id} sandboxes cannot be opened over SSH`));
      const sandbox = await sandboxOf(deps, wt);
      if (!sandbox) return err(errors.worktreeNotFound(worktreeId));
      if ((await deps.provider.status(sandbox.ref).catch(() => 'unknown')) !== 'running') return err(errors.sandboxNotRunning(sandbox.ref.name));

      const sshHost = deps.editor.sshHost(sandbox.ref);
      const problems = sshForwardingProblems(await deps.ssh.effective(sshHost).catch(() => new Map()));
      if (problems.length) {
        return err(errors.editorUnavailable(`Your ssh config would forward into the sandbox (${problems.join('; ')}). Change it for ${sshHost} first.`));
      }
      // Checked before the window exists: its terminals would otherwise get VS Code's credential prompt at once.
      const bridges = await deps.editorSettings.credentialBridgesOn().catch((e: unknown) => [`VS Code settings could not be read (${e instanceof Error ? e.message : String(e)})`]);
      if (bridges.length) {
        const settings = VSCODE_CREDENTIAL_BRIDGES.map((b) => `"${credentialBridgeName(b)}": false`).join(' and ');
        return err(
          errors.editorUnavailable(
            `VS Code could hand your git credentials to the sandbox: ${bridges.join('; ')}. Set ${settings} in your VS Code user settings, then open it again.`,
          ),
        );
      }
      const authority = `ssh-remote+${sshHost}`;
      return ok({
        worktreeId,
        sshHost,
        folder: wt.guestPath,
        uri: `vscode://vscode-remote/${authority}${wt.guestPath}?windowId=_blank`,
        folderUri: `vscode-remote://${authority}${wt.guestPath}`,
      });
    },

    /**
     * For the VS Code extension in a sandbox window: which worktree this ssh host
     * belongs to. Worktrees sharing a sandbox share the host; `folder`, the folder
     * the window has open in the sandbox, tells them apart.
     */
    async findWorktreeBySshHost(sshHost: string, folder?: string): Promise<Result<WorktreeLookup, DomainError>> {
      const editor = deps.editor;
      if (!editor) return err(errors.worktreeNotFound(sshHost));
      const candidates: { wt: Worktree; project: Project; sandbox: Sandbox }[] = [];
      for (const project of await deps.projects.list()) {
        for (const wt of await deps.worktrees.listByProject(project.id)) {
          const sandbox = await sandboxOf(deps, wt);
          if (sandbox && editor.sshHost(sandbox.ref) === sshHost) candidates.push({ wt, project, sandbox });
        }
      }
      const inside = (w: Worktree) => folder !== undefined && (folder === w.guestPath || folder.startsWith(`${w.guestPath}/`));
      const found = candidates.filter((c) => inside(c.wt)).sort((a, b) => b.wt.guestPath.length - a.wt.guestPath.length)[0] ?? candidates[0];
      if (!found) return err(errors.worktreeNotFound(sshHost));
      return ok({
        projectId: found.project.id,
        projectName: found.project.name,
        worktree: { ...found.wt, sandbox: found.sandbox },
        sandboxStatus: await deps.provider.status(found.sandbox.ref).catch(() => 'unknown' as const),
        // The window's own terminals already run in the sandbox.
        claudeArgv: null,
        guestCwd: found.wt.guestPath,
      });
    },
  };
}
