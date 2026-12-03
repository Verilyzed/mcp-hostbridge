import { describe, expect, it } from 'vitest';
import { CLAUDE_LOGIN_SECRET } from '../src/usecases/claude-login';
import { harness } from './harness';

const OAUTH = 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz0123456789_-WXYZ';
const API_KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789-KEY1';
const ctx = { projectId: 'prj_1', worktreeId: 'wt_1' };

describe('Claude login', () => {
  it('starts without a login', async () => {
    const { uc } = harness();
    expect(await uc.getClaudeLogin()).toEqual({ configured: false, kind: null, setAt: null, hint: null });
    expect((await uc.claudeLaunchFor(ctx)).credential).toBeNull();
  });

  it('stores a setup-token, detects its kind and never returns the secret to the UI', async () => {
    const { uc, secrets, events } = harness();
    const r = await uc.setClaudeLogin({ secret: `  ${OAUTH}\n` });
    expect(r).toEqual({ ok: true, value: { configured: true, kind: 'oauth', setAt: '2026-01-01T00:00:00.000Z', hint: 'WXYZ' } });
    expect(JSON.stringify(await uc.getClaudeLogin())).not.toContain('abcdefghij');
    expect(JSON.parse(secrets.rows.get(CLAUDE_LOGIN_SECRET) ?? '{}')).toMatchObject({ kind: 'oauth', secret: OAUTH });
    expect(events.map((e) => e.type)).toContain('ClaudeLoginChanged');
    expect(JSON.stringify(events)).not.toContain(OAUTH);
  });

  it('hands the credential to a sandbox and records that it did', async () => {
    const { uc, events, tasks } = harness();
    const added = await uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await tasks.idle();
    if (!added.ok) throw new Error(added.error.message);
    const ctx = { projectId: added.value.id, worktreeId: added.value.worktrees[0]?.id ?? '' };
    await uc.setClaudeLogin({ secret: API_KEY });
    expect((await uc.claudeLaunchFor(ctx)).credential).toEqual({ kind: 'apiKey', secret: API_KEY });
    const issued = events.find((e) => e.type === 'ClaudeCredentialIssued');
    expect(issued).toMatchObject(ctx);
    expect(JSON.stringify(issued)).not.toContain(API_KEY);
  });

  it('rejects malformed values and unknown formats without an explicit kind', async () => {
    const { uc, secrets } = harness();
    expect((await uc.setClaudeLogin({ secret: 'has spaces and "quotes" in it, sadly' })).ok).toBe(false);
    expect((await uc.setClaudeLogin({ secret: 'short' })).ok).toBe(false);
    expect((await uc.setClaudeLogin({ secret: OAUTH, extra: 1 })).ok).toBe(false);
    const unknown = await uc.setClaudeLogin({ secret: 'abcdefghijklmnopqrstuvwxyz' });
    expect(!unknown.ok && unknown.error.message).toMatch(/kind/);
    expect(secrets.rows.size).toBe(0);
    expect((await uc.setClaudeLogin({ secret: 'abcdefghijklmnopqrstuvwxyz', kind: 'apiKey' })).ok).toBe(true);
  });

  it('signs out', async () => {
    const { uc } = harness();
    await uc.setClaudeLogin({ secret: OAUTH });
    await uc.clearClaudeLogin();
    expect((await uc.getClaudeLogin()).configured).toBe(false);
    expect((await uc.claudeLaunchFor(ctx)).credential).toBeNull();
  });

  it('treats a corrupt stored value as no login', async () => {
    const { uc, secrets } = harness();
    secrets.rows.set(CLAUDE_LOGIN_SECRET, 'not json');
    expect((await uc.getClaudeLogin()).configured).toBe(false);
  });
});

describe('agent channel', () => {
  it('reinstalls the guest agent and its wrappers before starting the relay', async () => {
    const h = harness();
    const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await h.tasks.idle();
    if (!added.ok) throw new Error(added.error.message);
    const worktreeId = added.value.worktrees[0]?.id ?? '';
    const before = h.provider.scripts.filter((s) => s.name === 'hb-install-guest').length;
    const sandboxId = (await h.deps.worktrees.get(worktreeId))?.sandboxId ?? '';
    const opened = await h.uc.openAgentChannel(sandboxId);
    expect(opened.ok).toBe(true);
    const installs = h.provider.scripts.filter((s) => s.name === 'hb-install-guest');
    expect(installs.length).toBe(before + 1);
    expect(installs.at(-1)).toMatchObject({ user: 'root', stdin: '// guest agent' });
  });
});

describe('default Claude model', () => {
  it('is Claude Code’s own default until set, validated, and handed out with the launch', async () => {
    const { harness } = await import('./harness');
    const h = harness();
    const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await h.tasks.idle();
    if (!added.ok) throw new Error(added.error.message);
    const ctx = { projectId: added.value.id, worktreeId: added.value.worktrees[0]?.id ?? '' };
    expect(await h.uc.getClaudeSettings()).toEqual({ model: null });
    expect((await h.uc.claudeLaunchFor(ctx)).model).toBeNull();
    expect((await h.uc.setClaudeSettings({ model: 'sonnet[1m]' })).ok).toBe(true);
    expect(await h.uc.claudeLaunchFor(ctx)).toEqual({ credential: null, model: 'sonnet[1m]' });
    const bad = await h.uc.setClaudeSettings({ model: '$(whoami)' });
    expect(!bad.ok && bad.error.code).toBe('InvalidArguments');
    expect((await h.uc.getClaudeSettings()).model).toBe('sonnet[1m]');
    expect(h.events.some((e) => e.type === 'ClaudeSettingsChanged')).toBe(true);
  });
});
