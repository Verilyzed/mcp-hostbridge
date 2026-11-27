import { describe, expect, it } from 'vitest';
import { assessRisks, type CommandSpec, MAX_REQUESTS_PER_HOUR } from '../src';
import { harness } from './harness';

async function setup() {
  const h = harness();
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  const ctx = { projectId: added.value.id, worktreeId: added.value.worktrees[0]?.id ?? '' };
  return { ...h, ctx };
}

const podInstall = {
  id: 'pod_install',
  description: 'Install CocoaPods dependencies',
  reason: 'The iOS build fails because Pods are missing',
  exec: ['pod', 'install', '--project-directory={{dir}}'],
  params: { dir: { type: 'path' } },
  args: { dir: '/workspace/ios' },
};

/** Lets the request reach the point where it waits for the user. */
async function pendingRequest(uc: Awaited<ReturnType<typeof setup>>['uc']) {
  for (let i = 0; i < 20; i++) {
    const [r] = await uc.listPendingRequests();
    if (r) return r;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('no pending request');
}

describe('request_command', () => {
  it('waits for the user, then runs the command once without keeping it', async () => {
    const { uc, ctx, runner, folders, events, configStore } = await setup();
    folders.files.add('/Users/dev/shop/ios');
    runner.reply = () => ({ stdout: 'Pod installation complete!\n' });
    const call = uc.requestCommand(ctx, podInstall);
    const request = await pendingRequest(uc);
    expect(request).toMatchObject({
      status: 'pending',
      reason: 'The iOS build fails because Pods are missing',
      preview: ['pod', 'install', '--project-directory=/Users/dev/shop/ios'],
    });
    expect(request.proposed.approval).toBe('ask');
    expect(runner.calls).toEqual([]);
    expect(events.map((e) => e.type)).toContain('CommandRequested');

    const decided = await uc.decideCommandRequest(request.id, { decision: 'once' });
    expect(decided.ok && decided.value.status).toBe('approved-once');
    const r = await call;
    expect(r.ok && r.value).toMatchObject({ decision: 'once', savedAsProjectCommand: false, edited: false });
    expect(r.ok && r.value.result.stdout).toBe('Pod installation complete!\n');
    expect(runner.calls[0]?.argv).toEqual(['pod', 'install', '--project-directory=/Users/dev/shop/ios']);
    expect((await uc.listRuns(ctx.projectId))[0]).toMatchObject({ commandId: 'pod_install', paletteId: 'request', decision: 'approved' });
    expect((await uc.listRequests(ctx.projectId))[0]?.runId).toMatch(/^run_/);
    expect((await uc.listAgentCommands(ctx)).map((c) => c.id)).not.toContain('pod_install');
    expect(configStore.files.size).toBe(0);
  });

  it('"always" saves it as a project command with the chosen approval', async () => {
    const { uc, ctx, runner, configStore } = await setup();
    const call = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    const request = await pendingRequest(uc);
    expect((await uc.decideCommandRequest(request.id, { decision: 'always', approval: 'auto' })).ok).toBe(true);
    const r = await call;
    expect(r.ok && r.value.savedAsProjectCommand).toBe(true);
    const saved = JSON.parse(configStore.files.get('/Users/dev/shop') ?? '{}');
    expect(saved.commands).toEqual([
      expect.objectContaining({ id: 'pod_install', exec: ['pod', 'install'], approval: 'auto' }),
    ]);
    const listed = (await uc.listAgentCommands(ctx)).find((c) => c.id === 'pod_install');
    expect(listed).toMatchObject({ paletteId: 'project', policy: { decision: 'allow' } });
    // Next time it is an ordinary command.
    expect((await uc.runCommand(ctx, 'pod_install', {})).ok).toBe(true);
    expect(runner.calls.length).toBe(2);
    expect((await uc.listRuns(ctx.projectId))[0]).toMatchObject({ paletteId: 'project', decision: 'auto' });

    expect((await uc.removeProjectCommand(ctx.projectId, 'pod_install')).ok).toBe(true);
    expect((await uc.listAgentCommands(ctx)).map((c) => c.id)).not.toContain('pod_install');
  });

  it('runs the version the user edited and tells the agent', async () => {
    const { uc, ctx, runner } = await setup();
    const call = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install', '--repo-update'], args: {} });
    const request = await pendingRequest(uc);
    const spec: Partial<CommandSpec> = { ...request.proposed, exec: ['pod', 'install'] };
    expect((await uc.decideCommandRequest(request.id, { decision: 'once', spec })).ok).toBe(true);
    const r = await call;
    expect(r.ok && r.value.edited).toBe(true);
    expect(runner.calls[0]?.argv).toEqual(['pod', 'install']);
  });

  it('refuses an edit that breaks the palette rules and keeps the request open', async () => {
    const { uc, ctx, timers } = await setup();
    const call = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    const request = await pendingRequest(uc);
    const bad = await uc.decideCommandRequest(request.id, {
      decision: 'once',
      spec: { ...request.proposed, exec: ['sh', '-c', '{{script}}'], params: { script: { type: 'string' } } },
    });
    expect(!bad.ok && bad.error.code).toBe('InvalidArguments');
    expect((await uc.listPendingRequests()).length).toBe(1);
    timers.fire();
    await call;
  });

  it('passes the denial reason to the agent and runs nothing', async () => {
    const { uc, ctx, runner } = await setup();
    const call = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    const request = await pendingRequest(uc);
    await uc.decideCommandRequest(request.id, { decision: 'deny', reason: 'run it in the VM' });
    const r = await call;
    expect(!r.ok && r.error.message).toMatch(/denied the command: run it in the VM/);
    expect(runner.calls).toEqual([]);
    expect((await uc.listRequests(ctx.projectId))[0]).toMatchObject({ status: 'denied', decisionNote: 'run it in the VM' });
  });

  it('expires when nobody answers', async () => {
    const { uc, ctx, timers } = await setup();
    const call = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    await pendingRequest(uc);
    timers.fire();
    const r = await call;
    expect(!r.ok && r.error.message).toMatch(/did not approve the command in time/);
    expect((await uc.listRequests(ctx.projectId))[0]?.status).toBe('expired');
  });

  it('rejects proposals that break the palette rules, before asking anyone', async () => {
    const { uc, ctx } = await setup();
    const shell = await uc.requestCommand(ctx, {
      ...podInstall,
      exec: ['sh', '-c', '{{script}}'],
      params: { script: { type: 'string' } },
      args: { script: 'rm -rf ~' },
    });
    expect(!shell.ok && shell.error.message).toMatch(/needs enum, pattern/);
    const noReason = await uc.requestCommand(ctx, { ...podInstall, reason: ' ' });
    expect(!noReason.ok && noReason.error.code).toBe('InvalidArguments');
    const approval = await uc.requestCommand(ctx, { ...podInstall, approval: 'auto' });
    expect(!approval.ok && approval.error.code).toBe('InvalidArguments');
    const badArgs = await uc.requestCommand(ctx, { ...podInstall, args: { dir: '/etc' } });
    expect(!badArgs.ok && badArgs.error.message).toMatch(/dir/);
    expect(await uc.listPendingRequests()).toEqual([]);
  });

  it('refuses ids that already exist', async () => {
    const { uc, ctx } = await setup();
    const imported = await uc.importPalette(
      { schemaVersion: 1, id: 'p', name: 'P', version: '1.0.0', commands: [{ id: 'pod_install', description: 'x', exec: ['pod'] }] },
      'test',
    );
    expect(imported.ok).toBe(true);
    await uc.installPalette(ctx.projectId, { id: 'p', version: '1.0.0' });
    const r = await uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    expect(!r.ok && r.error.message).toMatch(/already exists.*run_command/);
  });

  it('allows one waiting request per sandbox and a limited number per hour', async () => {
    const { uc, ctx, timers } = await setup();
    const first = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    await pendingRequest(uc);
    const second = await uc.requestCommand(ctx, { ...podInstall, id: 'other', params: {}, exec: ['pod', 'update'], args: {} });
    expect(!second.ok && second.error.code).toBe('RequestLimit');
    timers.fire();
    await first;
    for (let i = 1; i < MAX_REQUESTS_PER_HOUR; i++) {
      const p = uc.requestCommand(ctx, { ...podInstall, id: `cmd_${i}`, params: {}, exec: ['pod', 'install'], args: {} });
      await pendingRequest(uc);
      timers.fire();
      await p;
    }
    const over = await uc.requestCommand(ctx, { ...podInstall, id: 'one_more', params: {}, exec: ['pod'], args: {} });
    expect(!over.ok && over.error.message).toMatch(/per hour/);
  });

  it('"always" fails cleanly while project.json has unreviewed changes', async () => {
    const { uc, ctx, configStore, timers } = await setup();
    configStore.files.set('/Users/dev/shop', '{"palettes": []}');
    const call = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    const request = await pendingRequest(uc);
    const r = await uc.decideCommandRequest(request.id, { decision: 'always' });
    expect(!r.ok && r.error.code).toBe('ConfigChanged');
    expect((await uc.listPendingRequests()).length).toBe(1);
    timers.fire();
    await call;
  });

  it('expires requests left open by a daemon restart', async () => {
    const { uc, ctx, deps } = await setup();
    const call = uc.requestCommand(ctx, { ...podInstall, params: {}, exec: ['pod', 'install'], args: {} });
    const request = await pendingRequest(uc);
    // A new daemon: same storage, nobody waiting.
    const { createUseCases } = await import('../src');
    const restarted = createUseCases(deps);
    const r = await restarted.decideCommandRequest(request.id, { decision: 'once' });
    expect(!r.ok && r.error.code).toBe('RequestNotFound');
    expect((await restarted.listRequests(ctx.projectId))[0]?.status).toBe('expired');
    void call;
  });
});

describe('risk hints', () => {
  const spec = (exec: string[], extra: Partial<CommandSpec> = {}): CommandSpec => ({
    id: 'x',
    description: 'x',
    exec,
    params: {},
    env: [],
    timeoutSec: 300,
    approval: 'ask',
    ...extra,
  });
  const messages = (exec: string[], extra?: Partial<CommandSpec>) => assessRisks(spec(exec, extra)).map((r) => `${r.level}: ${r.message}`);

  it('flags privilege, shells, inline code, deletes, network and publishing', () => {
    expect(messages(['sudo', 'pod', 'install'])).toContain('high: sudo changes privileges or system settings');
    expect(messages(['bash', '-c', 'echo hi'])[0]).toMatch(/^high: bash runs whatever/);
    expect(messages(['python3', '-c', 'print(1)'])).toContain('high: python3 runs inline code');
    expect(messages(['rm', '-rf', 'build'])).toEqual(['high: rm can delete or overwrite files', 'medium: uses a force flag']);
    expect(messages(['curl', 'https://example.com'])).toContain('medium: curl talks to the network');
    expect(messages(['git', 'push', 'origin', 'main'])).toContain('high: git push sends things outside this machine');
    expect(messages(['cat', '/Users/me/.ssh/id_ed25519'])[0]).toMatch(/^high: touches a path outside the project/);
    expect(messages(['echo', '{{x}}'], { params: { x: { type: 'string', unconstrained: true } } })).toContain(
      'high: parameter x accepts any text',
    );
  });

  it('stays quiet for ordinary build tools', () => {
    expect(messages(['pod', 'install'])).toEqual([]);
    expect(messages(['xcodebuild', '-scheme', 'App', 'build'])).toEqual([]);
  });
});

describe('shared Claude login per project', () => {
  it('can be turned off for one project', async () => {
    const { uc, ctx } = await setup();
    await uc.setClaudeLogin({ secret: 'sk-ant-oat01-abcdefghijklmnopqrstuvwxyz' });
    expect(await uc.claudeCredentialFor(ctx)).not.toBeNull();
    expect((await uc.setSharedClaudeLogin(ctx.projectId, false)).ok).toBe(true);
    expect(await uc.claudeCredentialFor(ctx)).toBeNull();
    const view = await uc.getProject(ctx.projectId);
    expect(view.ok && view.value.sharedClaudeLogin).toBe(false);
  });
});
