import type { ProcessRunner } from '@hostbridge/core';

const START = '__HB_PATH_START__';
const END = '__HB_PATH_END__';

/**
 * The PATH the user's own terminal has. launchd (and GUI apps) start the daemon
 * with a minimal PATH, so tools added in ~/.zprofile or ~/.zshrc (Flutter SDK,
 * ~/.pub-cache/bin, version managers) would be missing for host commands.
 *
 * Asks the login shell once, at daemon start: `$SHELL -ilc` prints PATH between
 * markers (rc files may print other things). This runs the user's own dotfiles,
 * as the user, like opening a terminal does. No stdin, a timeout, and on any
 * failure null, so the caller keeps its fallback.
 */
export async function loginShellPath(
  runner: ProcessRunner,
  opts: { shell: string; env: Record<string, string>; timeoutMs?: number },
): Promise<string | null> {
  if (!opts.shell.startsWith('/')) return null;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const ask = runner
    .run([opts.shell, '-ilc', `printf '${START}%s${END}' "$PATH"`], {
      env: { ...opts.env, TERM: 'dumb' },
      timeoutMs,
      maxOutputBytes: 256 * 1024,
    })
    .then((r) => (r.timedOut ? null : parseLoginPath(r.stdout)))
    .catch(() => null);
  // A process the rc files start in the background can keep stdout open after the
  // shell is gone; the daemon must still start, so this has its own deadline.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((done) => {
    timer = setTimeout(() => done(null), timeoutMs + 1000);
  });
  try {
    return await Promise.race([ask, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/** The PATH between the markers, absolute entries only; null if there is none. */
export function parseLoginPath(stdout: string): string | null {
  const start = stdout.lastIndexOf(START);
  if (start < 0) return null;
  const end = stdout.indexOf(END, start);
  if (end < 0) return null;
  const entries = stdout.slice(start + START.length, end).split(':').filter((e) => e.startsWith('/') && !/[\n\r]/.test(e));
  return entries.length ? entries.join(':') : null;
}

/** First the login shell's entries, then fallback entries it lacks; no duplicates. */
export function mergePaths(...paths: (string | null)[]): string {
  const seen = new Set<string>();
  for (const path of paths) for (const entry of path?.split(':') ?? []) if (entry) seen.add(entry);
  return [...seen].join(':');
}
