#!/usr/bin/env node
// HostBridge guest agent. Installed at /opt/hostbridge/guest.js inside each sandbox.
// No dependencies; plain CommonJS for any Node >= 18.
//
//   relay        Started by the HostBridge daemon via `orbctl run`. Its stdin/stdout
//                is the only channel to the host. Listens on a Unix socket in the
//                user's home and multiplexes every connection over stdio as JSON lines:
//                {"c":<conn>,"t":"open"|"msg"|"close","m":<one JSON-RPC message>,"cwd":<on open, if announced>}
//                A client's first line may be {"hostbridge":"hello","cwd":<its working directory>};
//                the relay then puts the cwd on the connection's `open` frame, which is how the
//                host knows which worktree of a shared sandbox the client works in.
//   mcp          The stdio MCP server registered with Claude Code. Pipes stdio to the relay socket.
//   claude [args]  `hostbridge-claude`, and `claude` itself (a wrapper that comes first in
//                PATH): asks the host for the shared Claude login over the relay socket, then
//                runs the real `claude` with it in the environment (never on disk). Without a
//                login (or without the relay, after waiting briefly) it runs plain `claude`.
//   git-remote   `git-remote-hostbridge`: the remote helper for `origin` (hostbridge://origin)
//                in isolated sandboxes. There are no git credentials here, so it only
//                explains how to fetch and push instead.
//   call <tool> [json-args]
//                Minimal MCP client for checks: initialize, call one tool, print the result.
'use strict';

const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PROTOCOL = 1;
const socketPath = () => process.env.HB_SOCKET || path.join(os.homedir(), '.hostbridge', 'mcp.sock');

function lines(stream, onLine) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  });
}

/** What a client says first: where it works (`HB_CWD` overrides it, for tests that cannot run in /workspace). */
const helloLine = () => `${JSON.stringify({ hostbridge: 'hello', cwd: process.env.HB_CWD || process.cwd() })}\n`;

/** The announced cwd of a hello line; null for a malformed one; undefined if the line is no hello. */
function helloCwd(line) {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!m || m.hostbridge !== 'hello') return undefined;
  return typeof m.cwd === 'string' && m.cwd.length > 0 && m.cwd.length <= 4096 ? m.cwd : null;
}

function fail(message) {
  // One line on stderr: the daemon shows the last line as the reason.
  process.stderr.write(`hostbridge relay: ${message}\n`);
  process.exit(1);
}

function relay() {
  const file = socketPath();
  // Unix socket paths are limited to ~104 bytes (macOS) / 108 (Linux); longer ones fail confusingly.
  if (Buffer.byteLength(file) > 100) fail(`socket path is too long (${Buffer.byteLength(file)} bytes, max 100): ${file}`);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  try {
    fs.unlinkSync(file);
  } catch {}
  const conns = new Map();
  let next = 0;
  const send = (frame) => process.stdout.write(`${JSON.stringify(frame)}\n`);

  const server = net.createServer((socket) => {
    const c = ++next;
    conns.set(c, socket);
    // The connection is announced with its first line, so that it can carry the client's cwd.
    let opened = false;
    const open = (cwd) => {
      opened = true;
      send(cwd ? { c, t: 'open', cwd } : { c, t: 'open' });
    };
    lines(socket, (m) => {
      if (!opened) {
        const cwd = helloCwd(m);
        open(cwd);
        if (cwd !== undefined) return;
      }
      send({ c, t: 'msg', m });
    });
    const closed = () => {
      if (conns.delete(c) && opened) send({ c, t: 'close' });
    };
    socket.on('close', closed);
    socket.on('error', closed);
  });

  lines(process.stdin, (line) => {
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    const socket = conns.get(frame.c);
    if (!socket) return;
    if (frame.t === 'msg' && typeof frame.m === 'string') socket.write(`${frame.m}\n`);
    else if (frame.t === 'close') {
      conns.delete(frame.c);
      socket.end();
    }
  });

  const shutdown = () => {
    server.close();
    for (const s of conns.values()) s.destroy();
    try {
      fs.unlinkSync(file);
    } catch {}
    process.exit(0);
  };
  process.stdin.on('end', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  server.on('error', (e) => fail(`cannot listen on ${file}: ${e.message}`));
  server.listen(file, () => {
    fs.chmodSync(file, 0o600);
    send({ t: 'hello', v: PROTOCOL, pid: process.pid, socket: file });
  });
}

function connect(onError) {
  const socket = net.connect(socketPath());
  socket.on('error', (e) => {
    onError(
      e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
        ? 'HostBridge relay is not running in this sandbox. Is the HostBridge daemon running on the host?'
        : `HostBridge relay error: ${e.message}`,
    );
  });
  return socket;
}

function mcp() {
  const socket = connect((message) => {
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
  socket.write(helloLine());
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on('close', () => process.exit(0));
}

const CREDENTIAL_METHOD = 'hostbridge/claudeCredential';
/** How long `claude` waits for the relay and its answer (tests shorten it). */
const CREDENTIAL_TIMEOUT_MS = Number(process.env.HB_CREDENTIAL_WAIT_MS) || 5000;
const RELAY_RETRY_MS = 250;
/** Every wrapper HostBridge installs carries this line, so the real `claude` can be told apart. */
const WRAPPER_MARK = '# hostbridge wrapper';

/** The real Claude Code: the first `claude` on PATH that is not one of HostBridge's wrappers. */
function realClaude() {
  for (const dir of (process.env.PATH || '').split(':')) {
    if (!dir) continue;
    const candidate = path.join(dir, 'claude');
    let fd;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (!fs.statSync(candidate).isFile()) continue;
      fd = fs.openSync(candidate, 'r');
      const head = Buffer.alloc(512);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      if (head.subarray(0, n).toString('latin1').includes(WRAPPER_MARK)) continue;
      return candidate;
    } catch {
      continue;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  return null;
}

/** Skips Claude Code's first-start screens; pre-approves an API key's prompt. Best effort. */
function markOnboarded(credential) {
  const file = path.join(os.homedir(), '.claude.json');
  let config = {};
  try {
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) return;
  } catch (e) {
    if (e.code !== 'ENOENT') return; // unreadable or not JSON: leave the user's file alone
  }
  let changed = false;
  if (config.hasCompletedOnboarding !== true) {
    config.hasCompletedOnboarding = true;
    changed = true;
  }
  if (credential.kind === 'apiKey') {
    const responses = config.customApiKeyResponses && typeof config.customApiKeyResponses === 'object' ? config.customApiKeyResponses : {};
    const approved = Array.isArray(responses.approved) ? responses.approved : [];
    const id = credential.secret.slice(-20);
    if (!approved.includes(id)) {
      config.customApiKeyResponses = { ...responses, approved: [...approved, id] };
      changed = true;
    }
  }
  if (!changed) return;
  try {
    const tmp = `${file}.hostbridge-${process.pid}`;
    fs.writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch {}
}

/** Same rule as the host's (ClaudeModel): a model alias or id, nothing else reaches the environment. */
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,99}$/;

function claude(args) {
  const { spawn } = require('node:child_process');
  let launched = false;

  const launch = (credential, note, model = null) => {
    if (launched) return;
    launched = true;
    clearTimeout(timer);
    socket?.destroy();
    if (note) process.stderr.write(`hostbridge: ${note}\n`);
    const env = { ...process.env };
    delete env.HB_SOCKET;
    if (credential) {
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
      delete env.ANTHROPIC_API_KEY;
      if (credential.kind === 'oauth') env.CLAUDE_CODE_OAUTH_TOKEN = credential.secret;
      else env.ANTHROPIC_API_KEY = credential.secret;
      markOnboarded(credential);
    }
    // HostBridge's default model, unless this shell already chose one (ANTHROPIC_MODEL); --model and /model still win.
    if (model && !env.ANTHROPIC_MODEL) env.ANTHROPIC_MODEL = model;
    const program = realClaude();
    if (!program) {
      process.stderr.write('hostbridge: claude is not installed in this sandbox\n');
      process.exit(127);
    }
    // By full path: `claude` on PATH may be this wrapper.
    const child = spawn(program, args, { stdio: 'inherit', env });
    // The terminal sends Ctrl-C to the whole process group; claude handles it.
    process.on('SIGINT', () => {});
    for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
    child.on('error', (e) => {
      process.stderr.write(e.code === 'ENOENT' ? 'hostbridge: claude is not installed in this sandbox\n' : `hostbridge: ${e.message}\n`);
      process.exit(127);
    });
    child.on('exit', (code, signal) => {
      if (signal) {
        process.removeAllListeners(signal);
        process.kill(process.pid, signal);
      } else process.exit(code ?? 1);
    });
  };

  let connected = false;
  let socket;
  const timer = setTimeout(
    () =>
      launch(
        null,
        connected
          ? 'HostBridge did not answer in time; starting claude without the shared login.'
          : 'HostBridge relay is not running; starting claude without the shared login.',
      ),
    CREDENTIAL_TIMEOUT_MS,
  );
  // Right after the sandbox starts, the relay may not be up yet: keep trying until the timeout.
  const attempt = () => {
    socket = net.connect(socketPath());
    socket.on('error', () => {
      if (!launched && !connected) setTimeout(attempt, RELAY_RETRY_MS);
    });
    socket.on('connect', () => {
      connected = true;
      socket.write(helloLine());
      socket.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: CREDENTIAL_METHOD })}\n`);
    });
    socket.on('close', () => {
      if (connected) launch(null, null);
    });
    lines(socket, onLine);
  };
  const onLine = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== 1) return;
    const credential = msg.result && msg.result.credential;
    const model = msg.result && typeof msg.result.model === 'string' && MODEL.test(msg.result.model) ? msg.result.model : null;
    if (msg.error) launch(null, `${msg.error.message}; starting claude without the shared login.`);
    else if (credential && (credential.kind === 'oauth' || credential.kind === 'apiKey') && typeof credential.secret === 'string') {
      launch(credential, null, model);
    } else launch(null, null, model);
  };
  attempt();
}

function call(tool, argsJson) {
  if (!tool) {
    process.stderr.write('usage: guest.js call <tool> [json-args]\n');
    process.exit(2);
  }
  const args = argsJson ? JSON.parse(argsJson) : {};
  const socket = connect((message) => {
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
  const write = (msg) => socket.write(`${JSON.stringify(msg)}\n`);
  socket.write(helloLine());
  write({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'hostbridge-guest-call', version: '1' } },
  });
  lines(socket, (line) => {
    const msg = JSON.parse(line);
    if (msg.id === 1) {
      write({ jsonrpc: '2.0', method: 'notifications/initialized' });
      write({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args } });
    } else if (msg.id === 2) {
      process.stdout.write(`${JSON.stringify(msg.result ?? msg.error, null, 2)}\n`);
      socket.end();
      process.exit(msg.error || msg.result?.isError ? 1 : 0);
    }
  });
}

function gitRemote() {
  process.stderr.write(
    [
      'hostbridge: this sandbox has no git credentials, so git cannot reach the remote from here.',
      '  Fetch: use the git_fetch tool of the hostbridge MCP server (or Fetch in HostBridge); it updates origin/*.',
      '  Push:  commit, then use the git_push tool (the user approves it) or Push in HostBridge.',
      '',
    ].join('\n'),
  );
  process.exit(1);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'relay') relay();
else if (mode === 'mcp') mcp();
else if (mode === 'claude') claude(rest);
else if (mode === 'call') call(rest[0], rest[1]);
else if (mode === 'git-remote') gitRemote();
else {
  process.stderr.write('usage: guest.js relay | mcp | claude [args] | git-remote | call <tool> [json-args]\n');
  process.exit(2);
}
