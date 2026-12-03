import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { GUEST_NODE, GUEST_SCRIPT, GUEST_WRAPPER_MARK } from '@hostbridge/core';
import { ManualTimers } from '@hostbridge/core/testing';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { baseEnv, NodeProcessRunner, NodeProcessSpawner } from '../src/adapters/process-runner';
import { RelaySupervisor } from '../src/mcp/relay-supervisor';
import { loadConfig } from '../src/config';
import { daemonDeps } from './helpers';

/**
 * The whole agent -> host path, with OrbStack replaced by local processes:
 * MCP client -> `guest.js mcp` (stdio) -> Unix socket -> `guest.js relay`
 * -> relay stdio -> daemon MCP server -> use cases -> real host command.
 */
const guest = createRequire(import.meta.url).resolve('@hostbridge/guest/guest.js');
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

let env: Awaited<ReturnType<typeof daemonDeps>>;
let supervisor: RelaySupervisor;
let socket: string;
let projectId: string;
let worktreeId: string;
const timers = new ManualTimers(); // approvals never expire during the test

async function until<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function connectClient() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [guest, 'mcp'],
    env: { ...baseEnv(), HB_SOCKET: socket },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');

beforeAll(async () => {
  const spawner = new NodeProcessSpawner();
  env = await daemonDeps({ realFolders: true, realMarketplace: true, runner: new NodeProcessRunner(), timers });
  socket = join(env.dir, 'mcp.sock');
  env.provider.options.spawner = spawner;
  env.provider.options.mapSpawnArgv = (argv) =>
    argv.map((a) => (a === GUEST_NODE ? process.execPath : a === GUEST_SCRIPT ? guest : a));
  env.provider.options.spawnEnv = { ...baseEnv(), HB_SOCKET: socket };

  const project = join(env.dir, 'project');
  mkdirSync(project);
  await env.uc.ensureBuiltinSource(loadConfig({}).marketplaceDir);
  const added = await env.uc.addProject({ name: 'e2e', hostPath: project });
  if (!added.ok) throw new Error(added.error.message);
  await env.tasks.idle();
  projectId = added.value.id;
  worktreeId = added.value.worktrees[0]?.id ?? '';
  const installed = await env.uc.installFromSource(projectId, 'hostbridge', 'diagnostics', '1.0.0');
  if (!installed.ok) throw new Error(installed.error.message);

  supervisor = new RelaySupervisor(env.uc, env.events, quiet);
  await supervisor.start();
  await until(() => supervisor.statuses().find((s) => s.state === 'connected'));
});

afterAll(() => {
  supervisor?.stop();
  env?.cleanup();
});

describe('agent -> host over the relay', () => {
  it('lists the HostBridge tools', async () => {
    const client = await connectClient();
    const tools = (await client.listTools()).tools.map((t) => t.name);
    // Each command is its own tool too (default), so the agent sees host_info like any tool.
    // The main folder has no branch of its own: of the host features only git_fetch applies.
    expect(tools).toEqual([
      'list_commands',
      'run_command',
      'get_command_log',
      'request_command',
      'send_command_input',
      'stop_command',
      'list_running_commands',
      'host_info',
      'host_echo',
      'git_fetch',
      'get_project_config',
    ]);
    const commands = JSON.parse(textOf(await client.callTool({ name: 'list_commands', arguments: {} })));
    expect(commands.map((c: { id: string }) => c.id)).toEqual(['host_info', 'host_echo']);
    await client.close();
  });

  it('runs a host command and records it in the audit log', async () => {
    const client = await connectClient();
    const r = await client.callTool({ name: 'run_command', arguments: { command: 'host_info' } });
    const result = JSON.parse(textOf(r));
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toMatch(process.platform === 'darwin' ? /Darwin/ : /Linux/);
    const [run] = await env.uc.listRuns(projectId);
    expect(run).toMatchObject({ commandId: 'host_info', worktreeId, decision: 'auto', status: 'finished' });
    await client.close();
  });

  it('waits for the user to approve, then runs', async () => {
    const client = await connectClient();
    const call = client.callTool({ name: 'run_command', arguments: { command: 'host_echo', args: { message: 'hello host' } } });
    const [pending] = await until(async () => {
      const list = await env.uc.listPendingApprovals();
      return list.length ? list : undefined;
    });
    expect(pending?.argv).toEqual(['echo', 'hello host']);
    await env.uc.decideApproval(pending?.id ?? '', true, null);
    expect(JSON.parse(textOf(await call)).stdout).toBe('hello host\n');
    await client.close();
  });

  it('reports a denial to the agent as a tool error', async () => {
    const client = await connectClient();
    const call = client.callTool({ name: 'run_command', arguments: { command: 'host_echo', args: { message: 'nope' } } });
    const [pending] = await until(async () => {
      const list = await env.uc.listPendingApprovals();
      return list.length ? list : undefined;
    });
    await env.uc.decideApproval(pending?.id ?? '', false, 'not today');
    const r = await call;
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/ApprovalDenied: The user denied the command: not today/);
    await client.close();
  });

  it('rejects arguments outside the schema without running anything', async () => {
    const client = await connectClient();
    const before = (await env.uc.listRuns(projectId)).length;
    const r = await client.callTool({
      name: 'run_command',
      arguments: { command: 'host_echo', args: { message: '$(touch /tmp/pwned)' } },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/InvalidArguments/);
    expect((await env.uc.listRuns(projectId)).length).toBe(before);
    await client.close();
  });

  it('exposes commands as their own tools (default), can turn that off, and notifies open sessions', async () => {
    const client = await connectClient();
    const r = await client.callTool({ name: 'host_info', arguments: {} });
    expect(JSON.parse(textOf(r)).exitCode).toBe(0);
    let changed = false;
    client.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/tools/list_changed') changed = true;
    };
    await env.uc.setMcpOptions(projectId, { commandTools: false });
    await until(() => changed);
    expect((await client.listTools()).tools.map((t) => t.name)).not.toContain('host_info');
    await env.uc.setMcpOptions(projectId, { commandTools: true });
    await client.close();
  });

  it('the relay explains a socket path that is too long', async () => {
    const r = await promisify(execFile)(process.execPath, [guest, 'relay'], {
      env: { ...baseEnv(), HB_SOCKET: `/tmp/${'x'.repeat(120)}.sock` },
    }).catch((e: { code: number; stderr: string }) => e);
    expect((r as { code: number }).code).toBe(1);
    expect((r as { stderr: string }).stderr).toMatch(/hostbridge relay: socket path is too long/);
  });

  it('works from the guest CLI used by the phase 1 check', async () => {
    const { stdout } = await promisify(execFile)(process.execPath, [guest, 'call', 'run_command', '{"command":"host_info"}'], {
      env: { ...baseEnv(), HB_SOCKET: socket },
    });
    expect(JSON.parse(JSON.parse(stdout).content[0].text).exitCode).toBe(0);
  });

  it('restarts the relay when it crashes, and clients can reconnect', async () => {
    const first = await until(() => supervisor.statuses().find((s) => s.state === 'connected' && s.relayPid));
    process.kill(first.relayPid as number, 'SIGKILL');
    await until(() => supervisor.statuses().find((s) => s.state === 'retrying'));
    const again = await until(() =>
      supervisor.statuses().find((s) => s.state === 'connected' && s.relayPid && s.relayPid !== first.relayPid),
    );
    expect(again.relayPid).not.toBe(first.relayPid);
    const client = await connectClient();
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });
});


describe('request_command over MCP', () => {
  it('blocks until the user approves "always", runs it, and lists it afterwards', async () => {
    const client = await connectClient();
    const call = client.callTool({
      name: 'request_command',
      arguments: {
        id: 'host_date',
        description: 'Print the host date',
        reason: 'I need the host time zone',
        exec: ['date', '+%Z'],
      },
    });
    const [request] = await until(async () => {
      const list = await env.uc.listPendingRequests();
      return list.length ? list : undefined;
    });
    expect(request?.preview).toEqual(['date', '+%Z']);
    const decided = await env.uc.decideCommandRequest(request?.id ?? '', { decision: 'always' });
    expect(decided.ok).toBe(true);
    const r = JSON.parse(textOf(await call));
    expect(r).toMatchObject({ decision: 'always', savedAsProjectCommand: true, exitCode: 0 });
    const commands = JSON.parse(textOf(await client.callTool({ name: 'list_commands', arguments: {} })));
    expect(commands.map((c: { id: string }) => c.id)).toContain('host_date');
    await env.uc.removeProjectCommand(projectId, 'host_date');
    await client.close();
  });

  it('returns validation problems as a tool error without asking the user', async () => {
    const client = await connectClient();
    const r = await client.callTool({
      name: 'request_command',
      arguments: { id: 'bad', description: 'x', reason: 'y', exec: ['sh', '-c', '{{s}}'], params: { s: { type: 'string' } } },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/InvalidArguments.*enum, pattern/);
    expect(await env.uc.listPendingRequests()).toEqual([]);
    await client.close();
  });
});

describe('hostbridge-claude: shared Claude login over the relay', () => {
  const OAUTH = 'sk-ant-oat01-e2e-token-abcdefghijklmnopqrstuvwxyz';
  let home: string;
  let bin: string;

  beforeAll(() => {
    home = join(env.dir, 'guest-home');
    bin = join(env.dir, 'guest-bin');
    mkdirSync(home);
    mkdirSync(bin);
    // Stand-in for Claude Code: prints what it was started with.
    writeFileSync(
      join(bin, 'claude'),
      '#!/bin/sh\nprintf "oauth=%s\\napikey=%s\\nargs=%s\\n" "$CLAUDE_CODE_OAUTH_TOKEN" "$ANTHROPIC_API_KEY" "$*"\nexit 7\n',
    );
    chmodSync(join(bin, 'claude'), 0o755);
  });

  const launch = async (sock = socket, opts: { argv?: string[]; path?: string } = {}) => {
    try {
      const [program, ...args] = opts.argv ?? [process.execPath, guest, 'claude', '--resume', 'x'];
      const r = await promisify(execFile)(program as string, args, {
        env: { ...baseEnv(), HOME: home, PATH: opts.path ?? `${bin}:${process.env.PATH}`, HB_SOCKET: sock, HB_CREDENTIAL_WAIT_MS: '1500' },
      });
      return { code: 0, stdout: r.stdout, stderr: r.stderr };
    } catch (e) {
      const x = e as { code: number; stdout: string; stderr: string };
      return { code: x.code, stdout: x.stdout, stderr: x.stderr };
    }
  };

  it('runs plain claude when no login is set, passing args and exit code through', async () => {
    const r = await launch();
    expect(r.code).toBe(7);
    expect(r.stdout).toBe('oauth=\napikey=\nargs=--resume x\n');
    expect(existsSync(join(home, '.claude.json'))).toBe(false);
  });

  it('starts claude with the host login in its environment and skips onboarding', async () => {
    const set = await env.uc.setClaudeLogin({ secret: OAUTH });
    expect(set.ok).toBe(true);
    const r = await launch();
    expect(r.stdout).toBe(`oauth=${OAUTH}\napikey=\nargs=--resume x\n`);
    expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))).toEqual({ hasCompletedOnboarding: true });
  });

  it('starts claude with the default model from Settings, unless the shell chose one', async () => {
    const modelBin = join(env.dir, 'guest-bin-model');
    mkdirSync(modelBin, { recursive: true });
    writeFileSync(join(modelBin, 'claude'), '#!/bin/sh\nprintf "model=%s\\n" "$ANTHROPIC_MODEL"\n');
    chmodSync(join(modelBin, 'claude'), 0o755);
    const path = `${modelBin}:${process.env.PATH}`;
    expect((await launch(socket, { path })).stdout).toBe('model=\n');
    expect((await env.uc.setClaudeSettings({ model: 'opus' })).ok).toBe(true);
    expect((await launch(socket, { path })).stdout).toBe('model=opus\n');
    const own = await launch(socket, { path, argv: ['/usr/bin/env', 'ANTHROPIC_MODEL=haiku', process.execPath, guest, 'claude'] });
    expect(own.stdout).toBe('model=haiku\n');
    expect((await env.uc.setClaudeSettings({ model: 'opus; rm -rf ~' })).ok).toBe(false);
    await env.uc.setClaudeSettings({ model: null });
  });

  it('pre-approves an API key and keeps existing settings', async () => {
    const key = 'sk-ant-api03-e2e-key-abcdefghijklmnopqrstuvwxyz0123';
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ theme: 'dark', hasCompletedOnboarding: true }));
    await env.uc.setClaudeLogin({ secret: key });
    const r = await launch();
    expect(r.stdout).toBe(`oauth=\napikey=${key}\nargs=--resume x\n`);
    expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))).toEqual({
      theme: 'dark',
      hasCompletedOnboarding: true,
      customApiKeyResponses: { approved: [key.slice(-20)] },
    });
  });

  it('falls back to plain claude when the relay is not running (after waiting for it)', async () => {
    const started = Date.now();
    const r = await launch(join(env.dir, 'missing.sock'));
    expect(r.stdout).toBe('oauth=\napikey=\nargs=--resume x\n');
    expect(r.stderr).toMatch(/relay is not running/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1400);
  });

  it('waits for a relay that comes up late (right after the sandbox started)', async () => {
    const late = join(env.dir, 'late.sock');
    const server = createServer((conn) => {
      // The client says hello (its cwd) first, then asks; answer the request once.
      let heard = '';
      conn.on('data', (chunk) => {
        heard += chunk;
        if (!heard.includes('claudeCredential') || conn.writableEnded) return;
        conn.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { credential: { kind: 'oauth', secret: OAUTH } } })}\n`);
      });
    });
    setTimeout(() => server.listen(late), 400);
    try {
      const r = await launch(late);
      expect(r.stdout).toBe(`oauth=${OAUTH}\napikey=\nargs=--resume x\n`);
      expect(r.stderr).toBe('');
    } finally {
      server.close();
    }
  });

  describe('plain `claude` through the launcher installed ahead of the real one', () => {
    let shimDir: string;
    beforeAll(() => {
      shimDir = join(env.dir, 'shim-bin');
      mkdirSync(shimDir);
      // What the bootstrap installs as /usr/local/bin/claude.
      writeFileSync(join(shimDir, 'claude'), `#!/bin/sh\n${GUEST_WRAPPER_MARK}\nexec "${process.execPath}" "${guest}" claude "$@"\n`);
      chmodSync(join(shimDir, 'claude'), 0o755);
    });

    it('starts the real claude by full path with the shared login, never itself', async () => {
      await env.uc.setClaudeLogin({ secret: OAUTH });
      const r = await launch(socket, { argv: ['claude', '--resume', 'x'], path: `${shimDir}:${bin}:${process.env.PATH}` });
      expect(r.code).toBe(7);
      expect(r.stdout).toBe(`oauth=${OAUTH}\napikey=\nargs=--resume x\n`);
    });

    it('says so when only the launcher is there', async () => {
      const r = await launch(socket, { argv: [join(shimDir, 'claude')], path: shimDir });
      expect(r.code).toBe(127);
      expect(r.stderr).toMatch(/claude is not installed/);
    });
  });

  it('keeps MCP sessions working next to credential requests', async () => {
    await env.uc.clearClaudeLogin();
    const client = await connectClient();
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
    await client.close();
  });
});

describe('background commands over the relay', () => {
  const devServer = {
    schemaVersion: 2,
    id: 'devserver',
    name: 'Dev server',
    version: '1.0.0',
    agentHint: 'The dev server runs on the Mac: start it with dev_serve.',
    commands: [
      {
        id: 'dev_serve',
        kind: 'background',
        description: 'Serve the app and reload on r',
        // Prints its key help, then answers each key like flutter run does.
        exec: ['bash', '-c', 'echo "Serving. Keys: r reload"; while IFS= read -r -n1 k; do [ "$k" = q ] && exit 0; echo "reloaded ($k)"; done'],
        ready: 'Keys: r reload',
        input: { r: 'reload', q: 'quit' },
        timeoutSec: 30,
        approval: 'auto',
      },
    ],
  };

  it('starts one, sends a key, reads the new output, and stops it; the palette hint is in the instructions', async () => {
    const installed = await env.uc.installPaletteFile(projectId, devServer);
    if (!installed.ok) throw new Error(installed.error.message);
    const client = await connectClient();
    expect(client.getInstructions()).toMatch(/start it with dev_serve/);
    const tools = (await client.listTools()).tools;
    expect(tools.find((t) => t.name === 'dev_serve')?.description).toMatch(/keeps running/);

    const started = JSON.parse(textOf(await client.callTool({ name: 'dev_serve', arguments: {} })));
    expect(started).toMatchObject({ kind: 'background', status: 'running', ready: true, input: { r: 'reload' } });
    const sent = JSON.parse(textOf(await client.callTool({ name: 'send_command_input', arguments: { runId: started.runId, key: 'r' } })));
    await until(async () => {
      const log = JSON.parse(textOf(await client.callTool({ name: 'get_command_log', arguments: { runId: started.runId, offset: sent.outputOffset } })));
      return /reloaded \(r\)/.test(log.text);
    });
    const running = JSON.parse(textOf(await client.callTool({ name: 'list_running_commands', arguments: {} })));
    expect(running.map((r: { commandId: string }) => r.commandId)).toEqual(['dev_serve']);
    const refused = await client.callTool({ name: 'send_command_input', arguments: { runId: started.runId, key: 'x' } });
    expect(refused.isError).toBe(true);

    expect((await client.callTool({ name: 'stop_command', arguments: { runId: started.runId } })).isError).toBeFalsy();
    expect(JSON.parse(textOf(await client.callTool({ name: 'list_running_commands', arguments: {} })))).toEqual([]);
    const run = (await env.uc.listRuns(projectId)).find((r) => r.id === started.runId);
    expect(run).toMatchObject({ status: 'finished', error: 'stopped by the agent' });
    expect(run?.stdout).toMatch(/sent r: reload[\s\S]*reloaded \(r\)/);
    await client.close();
    await env.uc.uninstallPalette(projectId, 'devserver');
  });
});
