import { GUEST_CLAUDE_COMMAND, WORKSPACE_GUEST_PATH, type WorktreeLookup } from '@hostbridge/core';
import * as vscode from 'vscode';
import type { HostBridgeClient } from './client';

/**
 * A VS Code window connected over SSH to an isolated sandbox. This extension
 * runs on the Mac side of such a window (extensionKind "ui"), so it can talk to
 * the daemon and check settings the sandbox cannot change.
 */

/** The ssh host of this window, if it is a Remote-SSH window (e.g. `hb-shop-x@orb`). */
export function sandboxSshHost(): string | null {
  if (vscode.env.remoteName !== 'ssh-remote') return null;
  const authority = vscode.workspace.workspaceFolders?.[0]?.uri.authority ?? '';
  const host = authority.startsWith('ssh-remote+') ? decodeURIComponent(authority.slice('ssh-remote+'.length)) : '';
  return /^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(host) ? host : null;
}

/** Claude in this window's own terminal, which already runs in the sandbox. */
export function openSandboxTerminal(found: WorktreeLookup): void {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
  const terminal = vscode.window.createTerminal({
    name: `Claude · ${found.worktree.branch ?? found.projectName} (isolated)`,
    shellPath: GUEST_CLAUDE_COMMAND,
    ...(folder ? { cwd: folder.with({ path: WORKSPACE_GUEST_PATH }) } : {}),
    iconPath: new vscode.ThemeIcon('lock'),
  });
  terminal.show();
}

/**
 * VS Code's git integration can answer git's credential questions in the
 * remote from this Mac (silently, if signed into GitHub here). In a sandbox
 * window both bridges must be off; offers to turn them off for all windows.
 */
export async function checkCredentialBridge(): Promise<void> {
  const bridges = [
    { section: 'git', key: 'terminalAuthentication' },
    { section: 'github', key: 'gitAuthentication' },
  ].filter((b) => vscode.workspace.getConfiguration(b.section).get<boolean>(b.key) !== false);
  if (!bridges.length) return;
  const names = bridges.map((b) => `${b.section}.${b.key}`).join(' and ');
  const fix = 'Turn off';
  const choice = await vscode.window.showWarningMessage(
    `HostBridge: this window is connected to an isolated sandbox, and ${names} could hand your git credentials to it. Turn them off (for all windows)?`,
    { modal: true },
    fix,
  );
  if (choice !== fix) return;
  for (const b of bridges) await vscode.workspace.getConfiguration(b.section).update(b.key, false, vscode.ConfigurationTarget.Global);
  void vscode.window.showInformationMessage('HostBridge: done. Reload the window so open terminals pick it up.', 'Reload').then((r) => {
    if (r) void vscode.commands.executeCommand('workbench.action.reloadWindow');
  });
}

/** Opens an isolated worktree's /workspace in a new window over SSH (the daemon checks the ssh config first). */
export async function openSandboxWindow(client: HostBridgeClient, found: WorktreeLookup): Promise<void> {
  if (found.sandboxStatus !== 'running') {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'HostBridge: starting sandbox and checking isolation…' },
      () => client.startSandbox(found.worktree.id),
    );
  }
  const target = await client.remoteEditor(found.worktree.id);
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(target.folderUri), { forceNewWindow: true });
}
