import { describe, expect, it } from 'vitest';
import { sshForwardingProblems } from '../src';
import { harness } from './harness';

const safe = new Map([
  ['user', ['hb-shop-x']],
  ['forwardagent', ['no']],
  ['forwardx11', ['no']],
]);

async function isolated(config: Map<string, string[]> = safe, bridgesOn: string[] = []) {
  const h = harness({ provider: { onScript: () => undefined } });
  h.deps.editor = { sshHost: (ref) => `${ref.name}@orb` };
  h.deps.ssh = { effective: async () => config };
  h.deps.editorSettings = { credentialBridgesOn: async () => bridgesOn };
  h.git.addRepo('/Users/dev/shop', ['main']);
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  const created = await h.uc.createWorktree(added.value.id, 'feature/iso', undefined, 'isolated');
  if (!created.ok) throw new Error(created.error.message);
  await h.tasks.idle();
  const sandbox = await h.deps.sandboxes.get((await h.deps.worktrees.get(created.value.id))?.sandboxId ?? '');
  return { ...h, projectId: added.value.id, worktreeId: created.value.id, host: `${sandbox?.ref.name}@orb`, mainId: added.value.worktrees[0]?.id ?? '' };
}

describe('VS Code over SSH into isolated sandboxes', () => {
  it('hands out the sandbox folder over ssh when the Mac forwards nothing', async () => {
    const { uc, worktreeId, host } = await isolated();
    const r = await uc.remoteEditor(worktreeId);
    expect(r.ok && r.value).toEqual({
      worktreeId,
      sshHost: host,
      folder: '/workspace/feature-iso',
      uri: `vscode://vscode-remote/ssh-remote+${host}/workspace/feature-iso?windowId=_blank`,
      folderUri: `vscode-remote://ssh-remote+${host}/workspace/feature-iso`,
    });
  });

  it('refuses when the ssh config forwards the agent', async () => {
    const { uc, worktreeId } = await isolated(new Map([['forwardagent', ['yes']]]));
    const r = await uc.remoteEditor(worktreeId);
    expect(!r.ok && r.error).toMatchObject({ code: 'EditorUnavailable' });
    expect(!r.ok && r.error.message).toMatch(/ForwardAgent/);
  });

  it('needs a running isolated sandbox', async () => {
    const h = await isolated();
    expect((await h.uc.remoteEditor(h.mainId)).ok).toBe(false); // mounted: open its folder instead
    await h.uc.stopSandbox(h.worktreeId);
    const r = await h.uc.remoteEditor(h.worktreeId);
    expect(!r.ok && r.error.code).toBe('SandboxNotRunning');
  });

  it('refuses while VS Code could hand git credentials to the sandbox, before any window opens', async () => {
    const { uc, worktreeId } = await isolated(safe, ['git.terminalAuthentication is on in settings.json']);
    const r = await uc.remoteEditor(worktreeId);
    expect(!r.ok && r.error).toMatchObject({ code: 'EditorUnavailable' });
    expect(!r.ok && r.error.message).toMatch(/"git\.terminalAuthentication": false and "github\.gitAuthentication": false/);
  });

  it('refuses when VS Code settings cannot be checked at all', async () => {
    const h = await isolated();
    h.deps.editorSettings = { credentialBridgesOn: async () => Promise.reject(new Error('settings.json is not valid JSON')) };
    const r = await h.uc.remoteEditor(h.worktreeId);
    expect(!r.ok && r.error.message).toMatch(/could not be read/);
    delete h.deps.editorSettings;
    expect((await h.uc.remoteEditor(h.worktreeId)).ok).toBe(false);
  });

  it('finds the worktree of a sandbox window by its ssh host', async () => {
    const { uc, worktreeId, host } = await isolated();
    const r = await uc.findWorktreeBySshHost(host);
    expect(r.ok && r.value).toMatchObject({ worktree: { id: worktreeId, mode: 'isolated' }, guestCwd: '/workspace/feature-iso', claudeArgv: null });
    expect((await uc.findWorktreeBySshHost('nope@orb')).ok).toBe(false);
  });

  it('tells the worktrees of a shared sandbox apart by the folder the window has open', async () => {
    const h = await isolated();
    const sandboxId = (await h.deps.worktrees.get(h.worktreeId))?.sandboxId ?? '';
    const joined = await h.uc.createWorktree(h.projectId, 'feature/two', undefined, 'isolated', sandboxId);
    if (!joined.ok) throw new Error(joined.error.message);
    await h.tasks.idle();
    const at = async (folder?: string) => {
      const r = await h.uc.findWorktreeBySshHost(h.host, folder);
      return r.ok ? { id: r.value.worktree.id, cwd: r.value.guestCwd } : null;
    };
    expect(await at('/workspace/feature-two')).toEqual({ id: joined.value.id, cwd: '/workspace/feature-two' });
    expect(await at('/workspace/feature-iso/src')).toEqual({ id: h.worktreeId, cwd: '/workspace/feature-iso' });
    // No folder (older extension): some worktree of the sandbox, not an error.
    expect(await at()).not.toBeNull();
    // Both open the same ssh host, each on its own folder.
    const target = await h.uc.remoteEditor(joined.value.id);
    expect(target.ok && target.value.folder).toBe('/workspace/feature-two');
  });
});

describe('sshForwardingProblems', () => {
  it('passes OrbStack’s defaults and flags anything forwarded', () => {
    expect(sshForwardingProblems(safe)).toEqual([]);
    expect(sshForwardingProblems(new Map())).toHaveLength(1);
    expect(sshForwardingProblems(new Map([['forwardagent', ['/tmp/agent.sock']]]))[0]).toMatch(/ForwardAgent/);
    expect(sshForwardingProblems(new Map([...safe, ['remoteforward', ['8080 localhost:80']]]))[0]).toMatch(/RemoteForward/);
    expect(sshForwardingProblems(new Map([...safe, ['forwardx11', ['yes']]]))[0]).toMatch(/X11/);
  });
});
