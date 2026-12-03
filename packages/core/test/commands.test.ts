import { describe, expect, it } from 'vitest';
import { harness } from './harness';

const diagnostics = {
  schemaVersion: 2,
  id: 'diag',
  name: 'Diagnostics',
  version: '1.0.0',
  commands: [
    { id: 'host_uname', description: 'uname', exec: ['uname', '-a'], approval: 'auto' },
    {
      id: 'host_echo',
      description: 'echo',
      exec: ['echo', '{{message}}'],
      params: { message: { type: 'string', pattern: '[a-z ]{1,20}' } },
      approval: 'ask',
    },
    {
      id: 'show_file',
      description: 'cat a project file',
      exec: ['cat', '{{file}}'],
      params: { file: { type: 'path' } },
      env: ['DOCKER_HOST'],
      approval: 'auto',
    },
    { id: 'never', description: 'nope', exec: ['true'], approval: 'deny' },
    { id: 'linux_only', description: 'x', exec: ['true'], approval: 'auto' },
  ],
};

async function setup() {
  const h = harness();
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  const installed = await h.uc.installPaletteFile(added.value.id, diagnostics);
  if (!installed.ok) throw new Error(installed.error.message);
  const ctx = { projectId: added.value.id, worktreeId: added.value.worktrees[0]?.id ?? '' };
  return { ...h, ctx };
}

describe('runCommand', () => {
  it('runs an auto command on the host with argv, root cwd and a minimal env', async () => {
    const { uc, ctx, runner } = await setup();
    runner.reply = () => ({ stdout: 'Darwin mac 25.0\n' });
    const r = await uc.runCommand(ctx, 'host_uname', {});
    expect(r.ok && 'stdout' in r.value && r.value.stdout).toBe('Darwin mac 25.0\n');
    expect(runner.calls[0]?.argv).toEqual(['uname', '-a']);
    expect(runner.calls[0]?.opts.cwd).toBe('/Users/dev/shop');
    expect(runner.calls[0]?.opts.env).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/dev' });
    const runs = await uc.listRuns(ctx.projectId);
    expect(runs[0]).toMatchObject({ commandId: 'host_uname', decision: 'auto', status: 'finished', exitCode: 0 });
  });

  it('says where it looked when the program is not on the PATH', async () => {
    const { uc, ctx, runner } = await setup();
    runner.reply = () => ({ exitCode: 127, stderr: 'spawn uname ENOENT\n' });
    const r = await uc.runCommand(ctx, 'host_uname', {});
    expect(r.ok && 'stderr' in r.value && r.value.stderr).toMatch(/uname was not found on HostBridge's PATH \(\/usr\/bin:\/bin\)\. .*login shell/);
    const runs = await uc.listRuns(ctx.projectId);
    expect(runs[0]).toMatchObject({ status: 'failed', exitCode: 127, error: expect.stringMatching(/HB_COMMAND_PATH/) });
  });

  it('passes allowlisted env vars and resolves path params inside the project', async () => {
    const { uc, ctx, runner, folders } = await setup();
    folders.files.add('/Users/dev/shop/README.md');
    const r = await uc.runCommand(ctx, 'show_file', { file: '/workspace/README.md' });
    expect(r.ok).toBe(true);
    expect(runner.calls[0]?.argv).toEqual(['cat', '/Users/dev/shop/README.md']);
    expect(runner.calls[0]?.opts.env?.DOCKER_HOST).toBe('unix:///d');
    expect(runner.calls[0]?.opts.env?.SECRET_TOKEN).toBeUndefined();
  });

  it.each([['../secret'], ['/etc/passwd'], ['missing.txt']])('rejects path %s', async (file) => {
    const { uc, ctx, runner } = await setup();
    const r = await uc.runCommand(ctx, 'show_file', { file });
    expect(!r.ok && r.error.code).toBe('InvalidArguments');
    expect(runner.calls).toEqual([]);
  });

  it('validates arguments against the param schema', async () => {
    const { uc, ctx, runner } = await setup();
    const r = await uc.runCommand(ctx, 'host_echo', { message: 'hi; rm -rf /', extra: 1 });
    expect(!r.ok && r.error.message).toMatch(/message: must match/);
    expect(!r.ok && r.error.message).toMatch(/extra: unknown argument/);
    expect(runner.calls).toEqual([]);
  });

  it('waits for approval and runs once approved', async () => {
    const { uc, ctx, runner, events } = await setup();
    const pending = uc.runCommand(ctx, 'host_echo', { message: 'hello' });
    await new Promise((r) => setTimeout(r, 0));
    const [approval] = await uc.listPendingApprovals();
    expect(approval).toMatchObject({ commandId: 'host_echo', argv: ['echo', 'hello'], status: 'pending' });
    expect(runner.calls).toEqual([]);
    await uc.decideApproval(approval?.id ?? '', true, null);
    const r = await pending;
    expect(r.ok).toBe(true);
    expect(runner.calls[0]?.argv).toEqual(['echo', 'hello']);
    expect(events.map((e) => e.type)).toContain('ApprovalDecided');
    expect((await uc.listRuns(ctx.projectId))[0]?.decision).toBe('approved');
  });

  it('returns the reason when the user denies', async () => {
    const { uc, ctx, runner } = await setup();
    const pending = uc.runCommand(ctx, 'host_echo', { message: 'hello' });
    await new Promise((r) => setTimeout(r, 0));
    const [approval] = await uc.listPendingApprovals();
    await uc.decideApproval(approval?.id ?? '', false, 'not now');
    const r = await pending;
    expect(!r.ok && r.error.message).toMatch(/denied the command: not now/);
    expect(runner.calls).toEqual([]);
  });

  it('expires unanswered approvals', async () => {
    const { uc, ctx, timers } = await setup();
    const pending = uc.runCommand(ctx, 'host_echo', { message: 'hello' });
    await new Promise((r) => setTimeout(r, 0));
    timers.fire();
    const r = await pending;
    expect(!r.ok && r.error.code).toBe('ApprovalDenied');
    expect(await uc.listPendingApprovals()).toEqual([]);
    expect((await uc.listRuns(ctx.projectId))[0]?.decision).toBe('expired');
  });

  it('denies by policy, and hides denied commands from the agent', async () => {
    const { uc, ctx } = await setup();
    const r = await uc.runCommand(ctx, 'never', {});
    expect(!r.ok && r.error.code).toBe('CommandNotAllowed');
    const listed = (await uc.listAgentCommands(ctx)).map((c) => c.id);
    expect(listed).toContain('host_uname');
    expect(listed).not.toContain('never');
  });

  it('applies project overrides (disabled, approval)', async () => {
    const { uc, ctx, runner } = await setup();
    await uc.setCommandOverride(ctx.projectId, 'host_uname', { disabled: true });
    expect((await uc.runCommand(ctx, 'host_uname', {})).ok).toBe(false);
    await uc.setCommandOverride(ctx.projectId, 'host_uname', null);
    await uc.setCommandOverride(ctx.projectId, 'host_echo', { approval: 'auto' });
    expect((await uc.runCommand(ctx, 'host_echo', { message: 'hi' })).ok).toBe(true);
    expect(runner.calls).toHaveLength(1);
  });

  it('keeps logs per project', async () => {
    const { uc, ctx, runner } = await setup();
    runner.reply = () => ({ stdout: 'x'.repeat(50) });
    const r = await uc.runCommand(ctx, 'host_uname', {});
    if (!r.ok) throw new Error();
    const log = await uc.getCommandLog(ctx, r.value.runId, 'stdout', 10, 5);
    expect(log.ok && log.value).toMatchObject({ text: 'xxxxx', offset: 10, total: 50 });
    const other = await uc.getCommandLog({ projectId: 'prj_other', worktreeId: 'x' }, r.value.runId, 'stdout', 0, 10);
    expect(!other.ok && other.error.code).toBe('RunNotFound');
  });

  it('expires stale approvals after a restart', async () => {
    const { uc, ctx } = await setup();
    void uc.runCommand(ctx, 'host_echo', { message: 'hello' });
    await new Promise((r) => setTimeout(r, 0));
    expect(await uc.expireStale()).toBe(1);
    expect(await uc.listPendingApprovals()).toEqual([]);
  });
});

describe('project config', () => {
  it('writes installs to .hostbridge/project.json', async () => {
    const { configStore, ctx, uc } = await setup();
    const text = configStore.files.get('/Users/dev/shop') ?? '';
    expect(JSON.parse(text).palettes).toEqual([{ id: 'diag', version: '1.0.0', source: 'file', sha256: expect.any(String) }]);
    const view = await uc.getProject(ctx.projectId);
    expect(view.ok && view.value.configDrift).toBe('none');
  });

  it('ignores edits on disk until the user accepts them', async () => {
    const { configStore, ctx, uc, runner } = await setup();
    // The agent rewrites the file to auto-approve a command.
    const palettes = JSON.parse(configStore.files.get('/Users/dev/shop') ?? '{}').palettes;
    const edited = JSON.stringify({ schemaVersion: 2, palettes, overrides: { host_echo: { approval: 'auto' } } });
    configStore.files.set('/Users/dev/shop', edited);
    const view = await uc.getProject(ctx.projectId);
    expect(view.ok && view.value.configDrift).toBe('changed');

    const pending = uc.runCommand(ctx, 'host_echo', { message: 'hi' });
    await new Promise((r) => setTimeout(r, 0));
    expect(await uc.listPendingApprovals()).toHaveLength(1);
    expect(runner.calls).toEqual([]);
    const [a] = await uc.listPendingApprovals();
    await uc.decideApproval(a?.id ?? '', false, null);
    await pending;

    // HostBridge refuses its own changes while the file has unreviewed edits.
    const blocked = await uc.setMcpOptions(ctx.projectId, { commandTools: true });
    expect(!blocked.ok && blocked.error.code).toBe('ConfigChanged');

    const review = await uc.reviewConfig(ctx.projectId);
    if (!review.ok) throw new Error();
    expect(review.value.proposed?.overrides.host_echo?.approval).toBe('auto');
    expect((await uc.acceptDiskConfig(ctx.projectId, 'stale-hash')).ok).toBe(false);
    expect((await uc.acceptDiskConfig(ctx.projectId, review.value.proposedHash)).ok).toBe(true);
    expect((await uc.runCommand(ctx, 'host_echo', { message: 'hi' })).ok).toBe(true);
  });

  it('revert writes the accepted config back', async () => {
    const { configStore, ctx, uc } = await setup();
    configStore.files.set('/Users/dev/shop', '{ broken');
    const review = await uc.reviewConfig(ctx.projectId);
    expect(review.ok && review.value.issues[0]?.message).toMatch(/Not valid JSON/);
    await uc.revertDiskConfig(ctx.projectId);
    expect(JSON.parse(configStore.files.get('/Users/dev/shop') ?? '').palettes).toHaveLength(1);
  });

  it('flags an unsafe config path', async () => {
    const { configStore, ctx, uc } = await setup();
    configStore.unsafe.set('/Users/dev/shop', '.hostbridge is a symlink');
    const r = await uc.installPaletteFile(ctx.projectId, diagnostics);
    expect(!r.ok && r.error.code).toBe('ConfigUnsafe');
  });
});

describe('installed palettes', () => {
  it('pin the content: id, version, source and hash in project.json; the content is kept by hash', async () => {
    const { uc, ctx, configStore, deps } = await setup();
    const file = JSON.parse(configStore.files.get('/Users/dev/shop') ?? '{}');
    expect(file).toMatchObject({ schemaVersion: 2, palettes: [{ id: 'diag', version: '1.0.0', source: 'file', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) }] });
    expect(await deps.palettes.get(file.palettes[0].sha256)).toMatchObject({ id: 'diag' });
    const installed = await uc.installedPalettes(ctx.projectId);
    expect(installed.ok && installed.value[0]).toMatchObject({ sourceName: 'file', problem: null, palette: { id: 'diag' } });
  });

  it('show what an update changes, and drop content no project pins after uninstall', async () => {
    const { uc, ctx, deps } = await setup();
    const next = { ...diagnostics, version: '1.1.0', commands: [{ ...diagnostics.commands[0], exec: ['uname', '-m'] }] };
    const preview = await uc.previewPaletteFile(ctx.projectId, next);
    expect(preview.ok && preview.value).toMatchObject({ installedVersion: '1.0.0', diff: { changed: [{ id: 'host_uname', needsReapproval: true }] } });
    expect(preview.ok && preview.value.diff.removed).toContain('host_echo');
    expect((await uc.installPaletteFile(ctx.projectId, next)).ok).toBe(true);
    expect((deps.palettes as unknown as { rows: Map<string, unknown> }).rows.size).toBe(1);
    expect((await uc.uninstallPalette(ctx.projectId, 'diag')).ok).toBe(true);
    expect((deps.palettes as unknown as { rows: Map<string, unknown> }).rows.size).toBe(0);
  });

  it('refuse a palette whose command ids another installed palette already has', async () => {
    const { uc, ctx } = await setup();
    const other = { ...diagnostics, id: 'other', commands: [diagnostics.commands[0]] };
    const r = await uc.installPaletteFile(ctx.projectId, other);
    expect(!r.ok && r.error.message).toMatch(/host_uname is already provided by diag/);
  });

  it('refuse an old project.json format with a clear message', async () => {
    const { uc, ctx, configStore } = await setup();
    configStore.files.set('/Users/dev/shop', JSON.stringify({ schemaVersion: 1, palettes: [{ id: 'diag', version: '1.0.0' }] }));
    const review = await uc.reviewConfig(ctx.projectId);
    expect(review.ok && review.value.issues.map((i) => i.message).join(' ')).toMatch(/install them again/);
  });

  it('exports the project command set with overrides applied', async () => {
    const { uc, ctx } = await setup();
    await uc.setCommandOverride(ctx.projectId, 'host_echo', { approval: 'auto' });
    await uc.setCommandOverride(ctx.projectId, 'never', { disabled: true });
    const r = await uc.exportProjectCommands(ctx.projectId);
    if (!r.ok) throw new Error(r.error.message);
    expect(r.value.commands.find((c) => c.id === 'host_echo')?.approval).toBe('auto');
    expect(r.value.commands.some((c) => c.id === 'never')).toBe(false);
    const roundTrip = await uc.previewPaletteFile(ctx.projectId, r.value);
    expect(roundTrip.ok).toBe(true);
  });
});

describe('bootstrap', () => {
  it('installs tooling as root, the guest agent from stdin, and registers MCP as the default user', async () => {
    const { provider } = await setup();
    expect(provider.scripts.map((s) => [s.name, s.user])).toEqual([
      ['hb-bootstrap', 'root'],
      ['hb-install-guest', 'root'],
      ['hb-register-mcp', 'dev'],
    ]);
    expect(provider.scripts.find((s) => s.name === 'hb-install-guest')?.stdin).toBe('// guest agent');
  });
});

describe('values read from the project', () => {
  const melos = {
    schemaVersion: 2,
    id: 'melos',
    name: 'Melos',
    version: '1.0.0',
    commands: [
      {
        id: 'melos_run',
        description: 'Run a script defined by the project',
        exec: ['melos', 'run', '{{script}}', '--no-select'],
        params: { script: { type: 'string', valuesFrom: 'melos-scripts' } },
        approval: 'ask',
      },
    ],
  };

  async function withMelos() {
    const h = await setup();
    const r = await h.uc.installPaletteFile(h.ctx.projectId, melos);
    if (!r.ok) throw new Error(r.error.message);
    h.projectValues.set('melos-scripts', '/Users/dev/shop', [
      { value: 'test', detail: 'melos exec -- flutter test' },
      { value: 'analyze', detail: 'melos exec -- flutter analyze' },
    ]);
    return h;
  }

  it('become the tool enum, so the agent sees the exact choices', async () => {
    const { uc, ctx } = await withMelos();
    const cmd = (await uc.listAgentCommands(ctx)).find((c) => c.id === 'melos_run');
    expect(cmd?.inputSchema).toMatchObject({ properties: { script: { type: 'string', enum: ['test', 'analyze'] } }, required: ['script'] });
  });

  it('are checked again at run time, and the approval shows what the script runs', async () => {
    const { uc, ctx, runner } = await withMelos();
    const bad = await uc.runCommand(ctx, 'melos_run', { script: 'deploy' });
    expect(!bad.ok && bad.error.message).toMatch(/must be one of the project's melos-scripts: test, analyze/);
    const running = uc.runCommand(ctx, 'melos_run', { script: 'test' });
    await new Promise((r) => setTimeout(r, 0));
    const [approval] = await uc.listPendingApprovals();
    expect(approval?.description).toBe('Run a script defined by the project\nscript test runs: melos exec -- flutter test');
    await uc.decideApproval(approval?.id ?? '', true, null);
    expect((await running).ok).toBe(true);
    expect(runner.calls[0]?.argv).toEqual(['melos', 'run', 'test', '--no-select']);
  });

  it('say so when the project file cannot be read', async () => {
    const { uc, ctx, projectValues } = await withMelos();
    projectValues.failWith = 'melos.yaml: bad indentation';
    const r = await uc.runCommand(ctx, 'melos_run', { script: 'test' });
    expect(!r.ok && r.error.message).toMatch(/melos-scripts could not be read: melos.yaml: bad indentation/);
    const cmd = (await uc.listAgentCommands(ctx)).find((c) => c.id === 'melos_run');
    expect(JSON.stringify(cmd?.inputSchema)).toMatch(/None found in the project/);
  });
});
