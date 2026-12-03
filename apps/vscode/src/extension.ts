import * as vscode from 'vscode';
import { type ApprovalRequest, FEATURE_TOOL_NAMES, type ProjectView, type WorkspaceMode, type WorktreeLookup } from '@hostbridge/core';
import { FALLBACK_GRACE_MS, shouldPopUp } from './approval-routing';
import { ApiError, HostBridgeClient, readDiscovery } from './client';
import { checkCredentialBridge, credentialBridgesOn, openSandboxTerminal, openSandboxWindow, sandboxSshHost } from './sandbox-window';

/**
 * HostBridge in the editor: finds the sandbox for the open folder, opens Claude
 * in it, shows pending host-command approvals, and creates branch worktrees.
 * All decisions happen in the daemon; this is a thin client.
 */
export function activate(context: vscode.ExtensionContext) {
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  status.command = 'hostbridge.openClaude';
  context.subscriptions.push(status);

  const approvals = new ApprovalsView();
  context.subscriptions.push(vscode.window.registerTreeDataProvider('hostbridge.approvals', approvals));

  let client: HostBridgeClient | null = null;
  let current: WorktreeLookup | null = null;
  let warnedVersion = false;
  const seen = new Set<string>();
  const firstSeen = new Map<string, number>();
  let pending = new Set<string>();
  const abort = new AbortController();
  context.subscriptions.push({ dispose: () => abort.abort() });

  async function connect(): Promise<HostBridgeClient | null> {
    const discovery = await readDiscovery();
    if (!discovery) {
      client = null;
      return null;
    }
    if (!client || client.discovery.token !== discovery.token) {
      client = new HostBridgeClient(discovery);
      const version = await client.health().catch(() => null);
      if (version && !version.ok && !warnedVersion) {
        warnedVersion = true;
        void vscode.window.showWarningMessage(version.message);
      }
      void listen(client);
    }
    return client;
  }

  function folderPath(): string | null {
    const editor = vscode.window.activeTextEditor?.document.uri;
    const folder = (editor && vscode.workspace.getWorkspaceFolder(editor)) ?? vscode.workspace.workspaceFolders?.[0];
    return folder?.uri.scheme === 'file' ? folder.uri.fsPath : null;
  }

  /** Set when this window is connected over SSH to a HostBridge sandbox. */
  const sshHost = sandboxSshHost();
  let checkedBridge = false;

  async function refresh() {
    const c = await connect().catch(() => null);
    const path = folderPath();
    current = !c ? null : sshHost ? await c.lookupSshHost(sshHost, vscode.workspace.workspaceFolders?.[0]?.uri.path).catch(() => null) : path ? await c.lookup(path).catch(() => null) : null;
    if (sshHost && current && !checkedBridge) {
      checkedBridge = true;
      // Normally already off (checked before opening); this catches windows opened some other way.
      // Terminals opened before the change keep the bridge until the window reloads.
      if (credentialBridgesOn().length) void checkCredentialBridge().then((off) => {
        if (!off) return;
        void vscode.window.showWarningMessage('HostBridge: turned off. Reload this window so terminals that are already open lose the bridge too.', 'Reload').then((r) => {
          if (r) void vscode.commands.executeCommand('workbench.action.reloadWindow');
        });
      });
    }
    if (!c) {
      status.text = '$(debug-disconnect) HostBridge';
      status.tooltip = 'The HostBridge daemon is not running';
      status.show();
    } else if (!current) {
      status.hide();
    } else {
      const name = current.worktree.sandbox?.ref.name ?? 'no sandbox';
      const state = current.worktree.state !== 'ready' ? current.worktree.state : current.sandboxStatus ?? 'unknown';
      const where = current.worktree.branch ?? current.projectName;
      const icon = current.worktree.mode === 'isolated' ? 'lock' : state === 'running' ? 'vm-running' : 'vm';
      status.text = `$(${icon}) ${where} · ${current.worktree.mode === 'isolated' ? 'isolated · ' : ''}${state}`;
      status.tooltip = `HostBridge: ${current.projectName}${current.worktree.branch ? ` (${current.worktree.branch})` : ''}, sandbox ${name} ${state}. Click to open Claude.`;
      status.show();
    }
    const list = c ? await c.approvals().catch(() => []) : [];
    approvals.set(list);
    pending = new Set(list.map((a) => a.id));
    const now = Date.now();
    for (const a of list) {
      if (seen.has(a.id)) continue;
      const first = firstSeen.get(a.id) ?? now;
      firstSeen.set(a.id, first);
      if (shouldPopUp({ approvalWorktreeId: a.worktreeId, windowWorktreeId: current?.worktree.id ?? null, firstSeenMs: first, nowMs: now })) {
        seen.add(a.id);
        void notifyApproval(a);
      } else {
        // Not this window's request: look again when the grace period is over.
        setTimeout(() => void refresh(), FALLBACK_GRACE_MS + 100).unref?.();
      }
    }
    for (const id of firstSeen.keys()) if (!pending.has(id)) firstSeen.delete(id);
  }

  async function notifyApproval(a: ApprovalRequest) {
    const choice = await vscode.window.showWarningMessage(
      (FEATURE_TOOL_NAMES as readonly string[]).includes(a.commandId)
        ? `HostBridge: the agent asks: ${a.description.split('\n')[0]}`
        : `HostBridge: ${a.commandId} wants to run on your Mac: ${a.argv.join(' ')}`,
      'Run it',
      'Deny',
    );
    if (!choice || !client) return;
    if (!pending.has(a.id)) {
      void vscode.window.showInformationMessage('HostBridge: this request was already decided in another window.');
      return;
    }
    await client.decide(a.id, choice === 'Run it').catch((e) => vscode.window.showErrorMessage(String(e.message ?? e)));
    void refresh();
  }

  async function listen(c: HostBridgeClient) {
    // Live updates; on any failure fall back to the poll below and retry later.
    for (let attempt = 0; !abort.signal.aborted && client === c; attempt++) {
      try {
        await c.events(() => void refresh(), abort.signal);
      } catch {
        /* daemon restarted or not reachable */
      }
      await new Promise((r) => setTimeout(r, Math.min(30_000, 1_000 * 2 ** attempt)));
    }
  }

  const command = (id: string, fn: (...args: never[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, async (...args: never[]) => {
        try {
          await fn(...args);
        } catch (e) {
          const message = e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
          void vscode.window.showErrorMessage(`HostBridge: ${message}`);
        }
      }),
    );

  /** Starts the sandbox if needed (isolation is proven again) and opens Claude in a terminal of this window. */
  async function openClaudeIn(found: WorktreeLookup) {
    const c = client;
    if (!c) throw new Error('The HostBridge daemon is not running.');
    if (found.worktree.state !== 'ready') throw new Error(`The sandbox is ${found.worktree.state}. See the HostBridge web app.`);
    // In a window that is already inside the sandbox, its own terminals run there.
    if (sshHost) return openSandboxTerminal(found);
    let target = found;
    if (found.sandboxStatus !== 'running') {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'HostBridge: starting sandbox and checking isolation…' },
        () => c.startSandbox(found.worktree.id),
      );
      target = await c.terminal(found.worktree.id);
    }
    const argv = target.claudeArgv;
    if (!argv?.length) throw new Error('The sandbox provider cannot open a terminal.');
    const isolated = target.worktree.mode === 'isolated';
    const terminal = vscode.window.createTerminal({
      name: `Claude · ${target.worktree.branch ?? target.projectName}${isolated ? ' (isolated)' : ''}`,
      shellPath: argv[0],
      shellArgs: argv.slice(1),
      iconPath: new vscode.ThemeIcon(isolated ? 'lock' : 'vm'),
    });
    terminal.show();
  }

  command('hostbridge.openClaude', async () => {
    await refresh();
    if (!client) throw new Error('The HostBridge daemon is not running.');
    if (!current) throw new Error('This folder is not part of a HostBridge project. Add it in the HostBridge web app.');
    await openClaudeIn(current);
    await refresh();
  });

  command('hostbridge.startSandbox', async () => {
    await refresh();
    if (!client || !current) throw new Error('No HostBridge sandbox for this folder.');
    await client.startSandbox(current.worktree.id);
    await refresh();
  });

  command('hostbridge.newWorktree', async () => {
    await refresh();
    const c = client;
    if (!c || !current) throw new Error('Open a folder of a HostBridge project first.');
    const projectId = current.projectId;
    const branch = await vscode.window.showInputBox({
      title: `New worktree for ${current.projectName}`,
      prompt: 'Branch name (new or existing). HostBridge creates its own sandbox for it.',
      placeHolder: 'feature/JIRA-123-login',
    });
    if (!branch) return;
    const project = (await c.projects()).find((p) => p.id === projectId);
    const modes: (vscode.QuickPickItem & { mode: WorkspaceMode })[] = [
      { mode: 'mounted', label: '$(folder) Mounted', detail: 'A git worktree folder on this Mac, shared with the sandbox. Host commands available.' },
      { mode: 'isolated', label: '$(lock) Isolated', detail: 'The sandbox keeps its own clone; nothing is shared. Git fetch/push go through HostBridge.' },
    ];
    if (project?.defaultMode === 'isolated') modes.reverse();
    const mode = await vscode.window.showQuickPick(modes, { title: `Mode for ${branch.trim()}`, placeHolder: 'How the code reaches the sandbox' });
    if (!mode) return;
    const wt = await c.createWorktree(projectId, branch.trim(), mode.mode);
    const ready = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `HostBridge: creating ${branch}…`, cancellable: true },
      async (_progress, token) => {
        for (let i = 0; i < 1200 && !token.isCancellationRequested; i++) {
          const found = await c.terminal(wt.id).catch(() => null);
          if (found && found.worktree.state !== 'creating') return found;
          await new Promise((r) => setTimeout(r, 1000));
        }
        return null;
      },
    );
    if (!ready) return;
    if (ready.worktree.state !== 'ready') throw new Error(ready.worktree.lastError ?? `Worktree is ${ready.worktree.state}`);
    if (ready.worktree.mode === 'isolated' || !ready.worktree.hostPath) {
      const choice = await vscode.window.showInformationMessage(`Isolated worktree ${branch} is ready.`, 'Open in New Window (SSH)', 'Open Claude Here');
      if (choice === 'Open in New Window (SSH)') await openSandboxWindow(c, ready);
      else if (choice) await openClaudeIn(ready);
      return;
    }
    const folder = ready.worktree.hostPath;
    const open = await vscode.window.showInformationMessage(`Worktree ${branch} is ready.`, 'Open in New Window');
    if (open) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
  });

  command('hostbridge.switchWorktree', async () => {
    const c = await connect();
    if (!c) throw new Error('The HostBridge daemon is not running.');
    const projects = await c.projects();
    const here = folderPath();
    const items = worktreePickItems(projects, here);
    if (!items.length) throw new Error('No HostBridge projects yet. Add one in the HostBridge web app.');
    const pick = await vscode.window.showQuickPick(items, {
      title: 'HostBridge: Switch Worktree',
      placeHolder: 'Type part of a branch or project name',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    if (!pick) return;
    // Isolated worktrees have no folder on this Mac: a new window over SSH, or Claude here.
    if (!pick.path) {
      const found = await c.terminal(pick.worktreeId);
      const how = await vscode.window.showQuickPick(
        [
          { label: '$(remote) Open in a new window (SSH)', detail: "The sandbox's /workspace; your ssh config is checked to forward nothing", ssh: true },
          { label: '$(terminal) Claude terminal in this window', detail: 'Only a terminal; nothing else connects to the sandbox', ssh: false },
        ],
        { title: `Isolated worktree ${found.worktree.branch ?? ''}` },
      );
      if (!how) return;
      return how.ssh ? openSandboxWindow(c, found) : openClaudeIn(found);
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(pick.path), { forceNewWindow: true });
  });

  command('hostbridge.openWebUi', async () => {
    const c = await connect();
    if (!c) throw new Error('The HostBridge daemon is not running.');
    await vscode.env.openExternal(vscode.Uri.parse(c.baseUrl));
  });
  command('hostbridge.refresh', () => refresh());
  command('hostbridge.approve', async (item: ApprovalItem) => {
    await client?.decide(item.approval.id, true);
    await refresh();
  });
  command('hostbridge.deny', async (item: ApprovalItem) => {
    const reason = await vscode.window.showInputBox({ prompt: 'Reason (optional, sent to the agent)' });
    if (reason === undefined) return;
    await client?.decide(item.approval.id, false, reason || undefined);
    await refresh();
  });

  // Leaving a sandbox window: have the daemon prove the sandbox's isolation again.
  if (sshHost) {
    context.subscriptions.push({
      dispose: () => {
        if (current && client) void client.verify(current.worktree.id).catch(() => {});
      },
    });
  }

  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => void refresh()));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void refresh()));
  const poll = setInterval(() => void refresh(), 15_000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });
  void refresh();
}

export function deactivate() {}

interface WorktreePick extends vscode.QuickPickItem {
  worktreeId: string;
  /** null: an isolated worktree (no host folder). */
  path: string | null;
}

/** Every worktree of every project; the one open here is listed last. */
function worktreePickItems(projects: ProjectView[], here: string | null): WorktreePick[] {
  const items: WorktreePick[] = [];
  for (const p of projects) {
    for (const w of p.worktrees) {
      if (w.state === 'deleting') continue;
      const root = w.hostPath;
      const open = here !== null && root !== null && (here === root || here.startsWith(`${root}/`));
      const icon = w.isDefault ? 'root-folder' : w.mode === 'isolated' ? 'lock' : 'git-branch';
      items.push({
        label: `$(${icon}) ${w.isDefault ? p.name : (w.branch ?? '')}`,
        description: `${w.isDefault ? 'main folder' : p.name}${w.mode === 'isolated' ? ' · isolated' : ''}${w.state !== 'ready' ? ` · ${w.state}` : ''}${open ? ' · open here' : ''}`,
        detail: root ?? `Isolated sandbox ${w.sandbox?.ref.name ?? ''}: opens Claude in this window`,
        worktreeId: w.id,
        path: root,
      });
    }
  }
  return items.sort((a, b) => Number(a.description?.endsWith('open here')) - Number(b.description?.endsWith('open here')));
}

class ApprovalItem extends vscode.TreeItem {
  constructor(readonly approval: ApprovalRequest) {
    super(approval.commandId, vscode.TreeItemCollapsibleState.None);
    this.description = approval.argv.join(' ');
    this.tooltip = new vscode.MarkdownString(
      `**${approval.commandId}** — ${approval.description}\n\n\`\`\`\n${approval.argv.join(' ')}\n\`\`\`\nin \`${approval.cwd}\``,
    );
    this.contextValue = 'approval';
    this.iconPath = new vscode.ThemeIcon('shield');
  }
}

class ApprovalsView implements vscode.TreeDataProvider<ApprovalItem> {
  #items: ApprovalRequest[] = [];
  readonly #changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.#changed.event;
  set(items: ApprovalRequest[]) {
    this.#items = items;
    this.#changed.fire();
  }
  getTreeItem(item: ApprovalItem) {
    return item;
  }
  getChildren() {
    return this.#items.map((a) => new ApprovalItem(a));
  }
}
