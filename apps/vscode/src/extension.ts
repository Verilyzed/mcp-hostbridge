import * as vscode from 'vscode';
import type { ApprovalRequest, ProjectView, WorktreeLookup } from '@hostbridge/core';
import { ApiError, HostBridgeClient, readDiscovery } from './client';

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

  async function refresh() {
    const c = await connect().catch(() => null);
    const path = folderPath();
    current = c && path ? await c.lookup(path).catch(() => null) : null;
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
      status.text = `$(${state === 'running' ? 'vm-running' : 'vm'}) ${where} · ${state}`;
      status.tooltip = `HostBridge: ${current.projectName}${current.worktree.branch ? ` (${current.worktree.branch})` : ''}, sandbox ${name} ${state}. Click to open Claude.`;
      status.show();
    }
    const list = c ? await c.approvals().catch(() => []) : [];
    approvals.set(list);
    for (const a of list) {
      if (seen.has(a.id)) continue;
      seen.add(a.id);
      void notifyApproval(a);
    }
  }

  async function notifyApproval(a: ApprovalRequest) {
    const choice = await vscode.window.showWarningMessage(
      `HostBridge: ${a.commandId} wants to run on your Mac: ${a.argv.join(' ')}`,
      'Run it',
      'Deny',
    );
    if (!choice || !client) return;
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

  command('hostbridge.openClaude', async () => {
    await refresh();
    if (!client) throw new Error('The HostBridge daemon is not running.');
    if (!current) throw new Error('This folder is not part of a HostBridge project. Add it in the HostBridge web app.');
    if (current.worktree.state !== 'ready') throw new Error(`The sandbox is ${current.worktree.state}. See the HostBridge web app.`);
    if (current.sandboxStatus !== 'running') {
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'HostBridge: starting sandbox and checking isolation…' },
        () => (client as HostBridgeClient).startSandbox(current?.worktree.id ?? ''),
      );
      await refresh();
    }
    const argv = current?.claudeArgv;
    if (!argv?.length) throw new Error('The sandbox provider cannot open a terminal.');
    const terminal = vscode.window.createTerminal({
      name: `Claude · ${current?.worktree.sandbox?.ref.name ?? 'sandbox'}`,
      shellPath: argv[0],
      shellArgs: argv.slice(1),
      iconPath: new vscode.ThemeIcon('vm'),
    });
    terminal.show();
  });

  command('hostbridge.startSandbox', async () => {
    await refresh();
    if (!client || !current) throw new Error('No HostBridge sandbox for this folder.');
    await client.startSandbox(current.worktree.id);
    await refresh();
  });

  command('hostbridge.newWorktree', async () => {
    await refresh();
    if (!client || !current) throw new Error('Open a folder of a HostBridge project first.');
    const branch = await vscode.window.showInputBox({
      title: `New worktree for ${current.projectName}`,
      prompt: 'Branch name (new or existing). HostBridge creates a git worktree and its own sandbox.',
      placeHolder: 'feature/JIRA-123-login',
    });
    if (!branch) return;
    const wt = await client.createWorktree(current.projectId, branch.trim());
    const c = client;
    const ready = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `HostBridge: creating ${branch}…`, cancellable: true },
      async (_progress, token) => {
        for (let i = 0; i < 1200 && !token.isCancellationRequested; i++) {
          const found = await c.lookup(wt.hostPath).catch(() => null);
          if (found && found.worktree.state !== 'creating') return found;
          await new Promise((r) => setTimeout(r, 1000));
        }
        return null;
      },
    );
    if (!ready) return;
    if (ready.worktree.state !== 'ready') throw new Error(ready.worktree.lastError ?? `Worktree is ${ready.worktree.state}`);
    const open = await vscode.window.showInformationMessage(`Worktree ${branch} is ready.`, 'Open in New Window');
    if (open) await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(wt.hostPath), { forceNewWindow: true });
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

  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(() => void refresh()));
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => void refresh()));
  const poll = setInterval(() => void refresh(), 15_000);
  context.subscriptions.push({ dispose: () => clearInterval(poll) });
  void refresh();
}

export function deactivate() {}

interface WorktreePick extends vscode.QuickPickItem {
  path: string;
}

/** Every worktree of every project; the one open here is listed last. */
function worktreePickItems(projects: ProjectView[], here: string | null): WorktreePick[] {
  const items: WorktreePick[] = [];
  for (const p of projects) {
    for (const w of p.worktrees) {
      if (w.state === 'deleting') continue;
      const open = here !== null && (here === w.hostPath || here.startsWith(`${w.hostPath}/`));
      items.push({
        label: `$(${w.isDefault ? 'root-folder' : 'git-branch'}) ${w.isDefault ? p.name : (w.branch ?? '')}`,
        description: `${w.isDefault ? 'main folder' : p.name}${w.state !== 'ready' ? ` · ${w.state}` : ''}${open ? ' · open here' : ''}`,
        detail: w.hostPath,
        path: w.hostPath,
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
