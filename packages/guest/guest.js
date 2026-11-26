#!/usr/bin/env node
// HostBridge guest agent. Installed at /opt/hostbridge/guest.js inside each sandbox.
// No dependencies; plain CommonJS for any Node >= 18.
//
//   relay        Started by the HostBridge daemon via `orbctl run`. Its stdin/stdout
//                is the only channel to the host. Listens on a Unix socket in the
//                user's home and multiplexes every connection over stdio as JSON lines:
//                {"c":<conn>,"t":"open"|"msg"|"close","m":<one JSON-RPC message>}
//   mcp          The stdio MCP server registered with Claude Code. Pipes stdio to the relay socket.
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
    send({ c, t: 'open' });
    lines(socket, (m) => send({ c, t: 'msg', m }));
    const closed = () => {
      if (conns.delete(c)) send({ c, t: 'close' });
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
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  socket.on('close', () => process.exit(0));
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

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'relay') relay();
else if (mode === 'mcp') mcp();
else if (mode === 'call') call(rest[0], rest[1]);
else {
  process.stderr.write('usage: guest.js relay | mcp | call <tool> [json-args]\n');
  process.exit(2);
}
