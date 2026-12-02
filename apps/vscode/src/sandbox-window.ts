import { credentialBridgeName, GUEST_CLAUDE_COMMAND, VSCODE_CREDENTIAL_BRIDGES, WORKSPACE_GUEST_PATH, type WorktreeLookup } from '@hostbridge/core';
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

/** The credential bridges this window still has on (VS Code's default is on). */
export function credentialBridgesOn() {
  return VSCODE_CREDENTIAL_BRIDGES.filter((b) => vscode.workspace.getConfiguration(b.section).get<boolean>(b.key) !== false);
}

/**
 * VS Code's git integration can answer git's credential questions in the
 * remote from this Mac (silently, if signed into GitHub here). For a sandbox
 * window both bridges must be off. Offers to turn them off for all windows;
 * true when they are off. A value set by the remote (workspace or machine
 * settings in the sandbox) cannot be fixed here: then the window must close.
 */
export async function checkCredentialBridge(): Promise<boolean> {
  const on = credentialBridgesOn();
  if (!on.length) return true;
  const fromRemote = on.filter((b) => {
    const i = vscode.workspace.getConfiguration(b.section).inspect<boolean>(b.key);
    return i?.workspaceValue === true || i?.workspaceFolderValue === true;
  });
  if (fromRemote.length) {
    void vscode.window.showErrorMessage(
      `HostBridge: settings in the sandbox turn ${fromRemote.map(credentialBridgeName).join(' and ')} back on, so it could get your git credentials. Close this window.`,
      { modal: true },
    );
    return false;
  }
  const names = on.map(credentialBridgeName).join(' and ');
  const fix = 'Turn off';
  const choice = await vscode.window.showWarningMessage(
    `HostBridge: ${names} could hand your git credentials to an isolated sandbox. Turn them off (for all windows)? Sandbox windows open only when they are off.`,
    { modal: true },
    fix,
  );
  if (choice !== fix) return false;
  for (const b of on) await vscode.workspace.getConfiguration(b.section).update(b.key, false, vscode.ConfigurationTarget.Global);
  return true;
}

/** Opens an isolated worktree's /workspace in a new window over SSH (the daemon checks the ssh config first). */
export async function openSandboxWindow(client: HostBridgeClient, found: WorktreeLookup): Promise<void> {
  if (found.sandboxStatus !== 'running') {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'HostBridge: starting sandbox and checking isolation…' },
      () => client.startSandbox(found.worktree.id),
    );
  }
  // Before the window exists: its terminals get VS Code's credential prompt from the start.
  if (!(await checkCredentialBridge())) return;
  const target = await client.remoteEditor(found.worktree.id);
  await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.parse(target.folderUri), { forceNewWindow: true });
}
