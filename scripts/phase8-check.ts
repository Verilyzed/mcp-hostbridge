/**
 * Phase 8 "done when" check, with the daemon running (`pnpm dev`) and OrbStack:
 *   - HostBridge's own marketplace is there; flutter and melos install from it,
 *     pinned by content hash;
 *   - flutter_test runs on the Mac;
 *   - melos_run takes only script names the project defines;
 *   - flutter_run starts on a device as a background command, hot-reloads with
 *     the r key and stops.
 * Asking Claude for `melos_run` (and seeing the script in the approval) is the
 * manual last step.
 *
 * Works on a throwaway clone of your Flutter (or Melos) project, so nothing is
 * written into your folder. Start a simulator or emulator first.
 *
 *   pnpm phase8:check --project ~/dev/my_app --device <id from flutter devices> [--script test]
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { CommandInfo, InstalledPalette, MarketplaceSource, ProjectView } from '@hostbridge/core';
import { loadConfig } from '../apps/daemon/src/config';

const arg = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const source = arg('project');
const device = arg('device');
const script = arg('script') ?? 'test';
if (!source || !device) {
  console.error('Usage: pnpm phase8:check --project <Flutter project, a git repository> --device <id from flutter devices> [--script <melos script>]');
  process.exit(2);
}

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
async function attempt<T>(method: string, path: string, body?: unknown): Promise<{ ok: true; value: T } | { ok: false; message: string }> {
  try {
    return { ok: true, value: await api<T>(method, path, body) };
  } catch (e) {
    return { ok: false, message: (e as Error).message };
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (ok: boolean, text: string) => {
  console.log(`  ${ok ? '✓' : '✗'} ${text}`);
  if (!ok) throw new Error(text);
};

const tag = randomBytes(3).toString('hex');
const clone = join(homedir(), `hostbridge-phase8-${tag}`);
execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'clone', '-q', resolve(source), clone], { stdio: 'inherit' });
const hasMelos = existsSync(join(clone, 'melos.yaml')) || /^melos:/m.test(existsSync(join(clone, 'pubspec.yaml')) ? readFileSync(join(clone, 'pubspec.yaml'), 'utf8') : '');

let projectId: string | undefined;
let runId: string | undefined;
let pass = false;
try {
  console.log(`HostBridge phase 8 check (daemon on port ${daemon.port}, device ${device})`);
  const sources = await api<MarketplaceSource[]>('GET', '/api/marketplace/sources');
  const builtin = sources.find((s) => s.id === 'hostbridge');
  step(builtin?.builtin === true && builtin.enabled && !builtin.lastError, 'HostBridge’s own marketplace is listed, on and readable');

  const added = await api<ProjectView>('POST', '/api/projects', { name: `phase8-${tag}`, hostPath: clone });
  projectId = added.id;
  let main = added.worktrees.find((w) => w.isDefault);
  for (let i = 0; i < 1200 && main?.state === 'creating'; i++) {
    if (i % 30 === 0) console.log('    waiting for the sandbox…');
    await sleep(1000);
    main = (await api<ProjectView>('GET', `/api/projects/${projectId}`)).worktrees.find((w) => w.isDefault);
  }
  step(main?.state === 'ready', 'the project’s sandbox is ready');
  const worktreeId = main?.id ?? '';

  for (const id of ['flutter', ...(hasMelos ? ['melos'] : [])]) {
    const entry = (await api<{ entries: { id: string; version: string; sourceId: string }[] }>('GET', `/api/projects/${projectId}/catalog`)).entries.find((e) => e.id === id);
    step(entry !== undefined, `${id} is offered`);
    await api('POST', `/api/projects/${projectId}/palettes`, { sourceId: entry?.sourceId, id, version: entry?.version });
  }
  const installed = await api<InstalledPalette[]>('GET', `/api/projects/${projectId}/palettes`);
  step(installed.every((p) => p.problem === null && /^[0-9a-f]{64}$/.test(p.ref.sha256)), 'installed and pinned by content hash');
  const commands = (await api<{ commands: CommandInfo[] }>('GET', `/api/projects/${projectId}/commands`)).commands;
  step(['flutter_test', 'flutter_run', 'flutter_attach'].every((c) => commands.some((x) => x.id === c)), 'flutter_test, flutter_run and flutter_attach are there');

  console.log('    running flutter_test on the Mac (may take a while)…');
  const test = await api<{ exitCode: number; stderr: string }>('POST', `/api/worktrees/${worktreeId}/commands/flutter_test`, { args: {} });
  step(test.exitCode !== 127, `flutter_test ran on the Mac (exit ${test.exitCode}${test.exitCode ? ': your tests decide that' : ''})`);

  if (hasMelos) {
    const bad = await attempt('POST', `/api/worktrees/${worktreeId}/commands/melos_run`, { args: { script: 'not-a-script-hb' } });
    step(!bad.ok && /must be one of the project's melos-scripts/.test(bad.message), `melos_run refuses a name the project does not define (${bad.ok ? 'it ran' : bad.message.split(': ').pop()})`);
    const good = await attempt<{ exitCode: number }>('POST', `/api/worktrees/${worktreeId}/commands/melos_run`, { args: { script } });
    step(good.ok && good.value.exitCode !== 127, `melos_run ${script} ran on the Mac${good.ok ? ` (exit ${good.value.exitCode})` : `: ${good.message}`}`);
  } else console.log('    (no Melos config in this project: melos steps skipped)');

  console.log('    starting flutter_run (builds the app first)…');
  const started = await api<{ runId: string; ready: boolean; status: string; output: string }>('POST', `/api/worktrees/${worktreeId}/commands/flutter_run`, {
    args: { device },
  });
  runId = started.runId;
  step(started.ready && started.status === 'running', `flutter_run is up and keeps running${started.ready ? '' : `; last output: ${started.output.slice(-400)}`}`);
  const before = (await api<{ total: number }>('GET', `/api/runs/${runId}/output?offset=0`)).total;
  await api('POST', `/api/runs/${runId}/input`, { key: 'r' });
  let reloaded = false;
  for (let i = 0; i < 60 && !reloaded; i++) {
    await sleep(1000);
    const out = await api<{ text: string }>('GET', `/api/runs/${runId}/output?offset=${before}`);
    reloaded = /Reloaded \d+ of \d+ librar|Performing hot reload/.test(out.text);
  }
  step(reloaded, 'the r key hot-reloads the app');
  await api('POST', `/api/runs/${runId}/stop`);
  const running = await api<unknown[]>('GET', `/api/projects/${projectId}/running`);
  step(running.length === 0, 'flutter_run stopped');
  runId = undefined;

  pass = true;
  console.log('\nPASS: palettes from the HostBridge marketplace, flutter_test, Melos scripts from the project, and hot reload through a background command');
  console.log(
    `\nLast step by hand: in a mounted worktree, ask Claude to run the Melos script "${script}" (melos_run) and check that the approval shows what the script runs; then ask it to start the app with flutter_run and hot-reload it.`,
  );
} catch (error) {
  console.error(`\nFAIL: ${(error as Error).message}`);
} finally {
  if (runId) await api('POST', `/api/runs/${runId}/stop`).catch(() => {});
  if (projectId) {
    await api('DELETE', `/api/projects/${projectId}`).then(
      () => console.log('Cleaned up.'),
      (e) => console.log(`Cleanup failed: ${(e as Error).message}`),
    );
  }
  rmSync(clone, { recursive: true, force: true });
}
process.exit(pass ? 0 : 1);
