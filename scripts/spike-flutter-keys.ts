/**
 * Phase 8 spike: can HostBridge drive `flutter run` (and so `flutter attach`)
 * through plain pipes, the way a background command would? Starts the app,
 * waits for Flutter's key help, sends `r` (hot reload) and `q` (quit), and
 * reports what worked, for three ways of writing a key:
 *
 *   pipe        stdin is a pipe, the key is written as is (no newline)
 *   pipe+nl     stdin is a pipe, the key followed by a newline
 *   pty         under `script` (a pseudo-terminal), the key as is
 *
 * Run on the Mac, in a Flutter project, with a device or simulator up:
 *   pnpm spike:flutter-keys --project ~/dev/my_app --device <id from flutter devices>
 * Optional: --only pipe|pipe+nl|pty
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { resolve } from 'node:path';

const arg = (name: string) => {
  const at = process.argv.indexOf(`--${name}`);
  return at > 0 ? process.argv[at + 1] : undefined;
};
const project = arg('project');
const device = arg('device');
const only = arg('only');
if (!project || !device) {
  console.error('Usage: pnpm spike:flutter-keys --project <flutter app folder> --device <device id> [--only pipe|pipe+nl|pty]');
  process.exit(2);
}

type Way = 'pipe' | 'pipe+nl' | 'pty';
const READY = /Flutter run key commands/;
const RELOADED = /Reloaded \d+ of \d+ librar|Performing hot reload/;
const START_TIMEOUT_MS = 10 * 60_000;
const STEP_TIMEOUT_MS = 60_000;

function start(way: Way): ChildProcess {
  const argv = ['flutter', 'run', '-d', device as string];
  const [cmd, args] =
    way === 'pty' ? ['script', ['-q', '/dev/null', ...argv]] : [argv[0] as string, argv.slice(1)];
  return spawn(cmd as string, args as string[], { cwd: resolve(project as string), stdio: ['pipe', 'pipe', 'pipe'] });
}

/** Resolves when `pattern` shows in the output after `from`, or false after `ms`. */
function waitFor(out: { text: string }, pattern: RegExp, from: number, ms: number): Promise<boolean> {
  return new Promise((done) => {
    const started = Date.now();
    const tick = setInterval(() => {
      if (pattern.test(out.text.slice(from))) {
        clearInterval(tick);
        done(true);
      } else if (Date.now() - started > ms) {
        clearInterval(tick);
        done(false);
      }
    }, 200);
  });
}

async function attempt(way: Way): Promise<{ ready: boolean; reloaded: boolean; quit: boolean }> {
  console.log(`\n=== ${way} ===`);
  const child = start(way);
  const out = { text: '' };
  const collect = (b: Buffer) => {
    out.text += b.toString('utf8');
    process.stdout.write(b);
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  const exited = new Promise<number | null>((done) => child.on('close', (code) => done(code)));
  const key = (k: string) => child.stdin?.write(way === 'pipe+nl' ? `${k}\n` : k);

  const ready = await waitFor(out, READY, 0, START_TIMEOUT_MS);
  let reloaded = false;
  let quit = false;
  if (ready) {
    const before = out.text.length;
    key('r');
    reloaded = await waitFor(out, RELOADED, before, STEP_TIMEOUT_MS);
    key('q');
    quit = await Promise.race([exited.then(() => true), new Promise<boolean>((d) => setTimeout(() => d(false), STEP_TIMEOUT_MS))]);
  }
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise((d) => setTimeout(d, 5000))]);
    if (child.exitCode === null) child.kill('SIGKILL');
  }
  return { ready, reloaded, quit };
}

const ways: Way[] = only ? [only as Way] : ['pipe', 'pipe+nl', 'pty'];
const results: Record<string, unknown> = {};
for (const way of ways) results[way] = await attempt(way);
console.log('\n=== result (send this back) ===');
console.log(JSON.stringify(results, null, 2));
