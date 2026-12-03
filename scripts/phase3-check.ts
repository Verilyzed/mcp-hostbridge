/**
 * Phase 3 "done when" check, with the daemon running (`pnpm dev`) and a Claude login
 * saved in the web UI (Settings → Claude login):
 *   - a new sandbox starts Claude through `hostbridge-claude` already logged in: a real
 *     one-line prompt succeeds without any login step, and no credentials file is written;
 *   - a Flutter project (pubspec.yaml) is detected, gets the `flutter` palette suggested,
 *     and the agent can run `flutter_devices` on the host over MCP (skipped if the host
 *     has no `flutter` on the daemon's command PATH).
 *
 *   pnpm phase3:check          # throwaway project in your home, removed afterwards
 *   pnpm phase3:check --keep   # keep it to try `hostbridge-claude` by hand
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { type ClaudeLoginStatus, GUEST_NODE, GUEST_SCRIPT, type ProjectView, type WorktreeLookup } from '@hostbridge/core';
import { loadConfig } from '../apps/daemon/src/config';

const run = promisify(execFile);
const keep = process.argv.includes('--keep');
const config = loadConfig();
let daemon: { port: number; token: string };
try {
  daemon = JSON.parse(readFileSync(join(config.home, 'daemon.json'), 'utf8'));
} catch {
  console.error('FAIL: the daemon is not running. Start it with `pnpm dev`.');
  process.exit(1);
}
async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${path}`, {
    method,
    headers: { authorization: `Bearer ${daemon.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? undefined : await res.json();
  if (!res.ok) throw new Error(`${method} ${path}: ${(data as { detail?: string })?.detail ?? res.status}`);
  return data as T;
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (ok: boolean, text: string) => {
  console.log(`  ${ok ? '✓' : '✗'} ${text}`);
  if (!ok) throw new Error(text);
};
const attempt = (argv: string[], timeout: number) =>
  run(argv[0] as string, argv.slice(1), { timeout }).catch((e) => ({
    stdout: String((e as { stdout?: string }).stdout ?? ''),
    stderr: String((e as { stderr?: string }).stderr ?? (e as Error).message),
  }));

const login = await api<ClaudeLoginStatus>('GET', '/api/settings/claude-login');
if (!login.configured) {
  console.error(
    'FAIL: no Claude login saved. Run `claude setup-token` on this Mac and paste the token in the web UI under Settings → Claude login.',
  );
  process.exit(1);
}

const tag = randomBytes(3).toString('hex');
const folder = join(homedir(), `hostbridge-phase3-${tag}`);
mkdirSync(folder);
writeFileSync(join(folder, 'pubspec.yaml'), `name: phase3_check_${tag}\nenvironment:\n  sdk: ">=3.0.0 <4.0.0"\n`);

let projectId: string | undefined;
let pass = false;
try {
  console.log(`HostBridge phase 3 check (daemon on port ${daemon.port}, login: ${login.kind} …${login.hint})`);
  const added = await api<ProjectView>('POST', '/api/projects', { name: `phase3-${tag}`, hostPath: folder });
  projectId = added.id;
  step(added.stack.suggestedPalettes.includes('flutter'), `pubspec.yaml suggests the flutter palette (${added.stack.suggestedPalettes.join(', ')})`);

  let project = added;
  for (let i = 0; i < 1200 && project.worktrees[0]?.state === 'creating'; i++) {
    if (i % 30 === 0) console.log('    waiting for the sandbox…');
    await sleep(1000);
    project = await api<ProjectView>('GET', `/api/projects/${projectId}`);
  }
  const wt = project.worktrees[0];
  step(wt?.state === 'ready', `sandbox ready: ${wt?.lastError ?? wt?.sandbox?.ref.name}`);

  const lookup = await api<WorktreeLookup>('GET', `/api/lookup?path=${encodeURIComponent(folder)}`);
  const argv = lookup.claudeArgv ?? [];
  step(argv.at(-1) === '/usr/local/bin/hostbridge-claude', `Open Claude uses the launcher: ${argv.join(' ')}`);
  const prefix = argv.slice(0, -1);

  // Give the relay a moment: it reinstalls the guest agent before it connects.
  for (let i = 0; i < 60; i++) {
    const channels = await api<{ worktreeId: string; state: string }[]>('GET', '/api/channels');
    if (channels.some((c) => c.worktreeId === wt?.id && c.state === 'connected')) break;
    await sleep(1000);
  }

  const answer = await attempt([...argv, '-p', 'Reply with exactly HB-PHASE3-OK and nothing else.'], 180_000);
  step(
    answer.stdout.includes('HB-PHASE3-OK'),
    `claude answers in a fresh sandbox without a login step (${(answer.stdout.trim() || answer.stderr.trim()).slice(0, 200)})`,
  );
  const files = await attempt([...prefix, '/bin/sh', '-c', 'ls -a ~/.claude 2>/dev/null; echo; cat ~/.claude.json 2>/dev/null'], 60_000);
  step(!files.stdout.includes('.credentials.json'), 'no credentials file was written in the sandbox');
  step(/"hasCompletedOnboarding":\s*true/.test(files.stdout), 'onboarding is marked as done');

  const flutter = await run('/bin/sh', ['-c', 'command -v flutter'], { env: { PATH: config.commandPath } }).catch(() => ({ stdout: '' }));
  if (!flutter.stdout.trim()) {
    console.log('  – flutter is not installed on this Mac; skipping the flutter_devices run');
  } else {
    await api('POST', `/api/projects/${projectId}/palettes`, { sourceId: 'hostbridge', id: 'flutter', version: '2.0.0' });
    const devices = await attempt(
      [...prefix, GUEST_NODE, GUEST_SCRIPT, 'call', 'run_command', '{"command":"flutter_devices"}'],
      300_000,
    );
    let exitCode: number | null = null;
    try {
      exitCode = JSON.parse(JSON.parse(devices.stdout).content[0].text).exitCode;
    } catch {}
    step(exitCode === 0, `the agent runs flutter_devices on the host over MCP (${exitCode ?? devices.stderr.trim().slice(0, 200)})`);
  }

  pass = true;
  console.log('\nPASS: one Claude login on the host works in a new sandbox');
  if (keep) console.log(`\nTry it by hand:\n  ${argv.join(' ')}`);
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (projectId && !keep) {
    await api('DELETE', `/api/projects/${projectId}`).then(
      () => console.log('Cleaned up.'),
      (e) => console.log(`Cleanup failed: ${(e as Error).message}`),
    );
  }
  if (!keep) rmSync(folder, { recursive: true, force: true });
}
process.exit(pass ? 0 : 1);
