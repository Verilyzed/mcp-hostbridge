import type { IsolationCheck, IsolationReport } from '../domain/sandbox';

/**
 * POSIX sh script run inside a sandbox to prove what it can reach on the host.
 * Provider-agnostic: it only reads /proc and the file system. Output is one
 * `key=value` per line so it can be parsed without trusting its shape.
 *
 * $1 = the guest path where the project folder must be mounted.
 */
export const ISOLATION_PROBE_SCRIPT = `
set -u
set -f
echo "probe=v1"
# Every mount whose file system type can carry host files into the guest.
while IFS= read -r line; do
  rest=\${line#* - }
  fstype=\${rest%% *}
  set -- $line
  target=$5
  case "$fstype" in
    virtiofs|9p|nfs|nfs4|cifs|smb3|smbfs|vboxsf|fuse.sshfs|fuse.virtiofs|fakeowner) echo "mount=$target" ;;
  esac
done < /proc/self/mountinfo
if [ -e /Users ]; then echo "users=present"; else echo "users=absent"; fi
if [ -d /mnt/mac ] && [ -n "$(ls -A /mnt/mac 2>/dev/null)" ]; then echo "mntmac=nonempty"; else echo "mntmac=empty"; fi
if command -v mac >/dev/null 2>&1; then
  if timeout 10 mac /usr/bin/true >/dev/null 2>&1; then echo "maccmd=works"; else echo "maccmd=blocked"; fi
else
  echo "maccmd=absent"
fi
if [ -n "\${SSH_AUTH_SOCK:-}" ] && [ -S "\${SSH_AUTH_SOCK:-}" ]; then echo "sshagent=present"; else echo "sshagent=absent"; fi
if [ -d "$WORKSPACE" ]; then echo "workspace=dir"; else echo "workspace=missing"; fi
echo "end=v1"
`;

/** argv for `SandboxProvider.exec`; runs the probe with `/bin/sh` (no host shell involved). */
export function isolationProbeArgv(guestPath: string): string[] {
  // WORKSPACE is passed as a positional parameter, never interpolated into the script.
  return ['/bin/sh', '-c', `WORKSPACE="$1"; shift; ${ISOLATION_PROBE_SCRIPT}`, 'hb-isolation-probe', guestPath];
}

/**
 * What the probe must find. Mounted mode: exactly the workspace (and, for a
 * branch worktree, the main `.git`) come from the host. Isolated mode: no host
 * folder at all, so `hostMounts` is empty and the workspace must not be one.
 */
export interface ProbeExpectation {
  /** Where the agent works, e.g. /workspace. */
  workspace: string;
  /** The only host mounts allowed, all required. */
  hostMounts: readonly string[];
}

/**
 * Turns probe output into a report. Fails closed: missing or unexpected output
 * marks the check as failed rather than passing it.
 */
export function parseIsolationProbe(stdout: string, expect: ProbeExpectation, checkedAt: string): IsolationReport {
  const values = new Map<string, string[]>();
  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq);
    const value = line.slice(eq + 1);
    values.set(key, [...(values.get(key) ?? []), value]);
  }
  const one = (key: string) => values.get(key)?.[0];
  const complete = one('probe') === 'v1' && one('end') === 'v1';
  const hostMounts = [...new Set((values.get('mount') ?? []).map(unescapeMountPath))].sort();
  const unexpected = hostMounts.filter((m) => !expect.hostMounts.includes(m));
  const missing = expect.hostMounts.filter((m) => !hostMounts.includes(m));
  const usersExplained = expect.hostMounts.some((m) => m.startsWith('/Users/'));
  const shared = expect.hostMounts.includes(expect.workspace);
  const { workspace } = expect;

  const checks: IsolationCheck[] = [
    {
      id: 'probe-complete',
      ok: complete,
      detail: complete ? 'Probe ran to the end' : 'Probe output was missing or incomplete',
    },
    shared
      ? {
          id: 'workspace-mounted',
          ok: complete && missing.length === 0 && one('workspace') === 'dir',
          detail: missing.length === 0 ? `${workspace} is mounted from the host` : `${missing.join(' and ')} not mounted from the host`,
        }
      : {
          id: 'workspace-not-shared',
          ok: complete && !hostMounts.includes(workspace),
          detail: hostMounts.includes(workspace) ? `${workspace} comes from the host` : `${workspace} is the sandbox's own folder`,
        },
    {
      id: shared ? 'only-workspace-shared' : 'no-host-folders',
      ok: complete && unexpected.length === 0,
      detail:
        unexpected.length > 0
          ? `Other host folders are mounted: ${unexpected.join(', ')}`
          : expect.hostMounts.length
            ? `No host folders other than ${expect.hostMounts.join(' and ')} are mounted`
            : 'No host folder is mounted',
    },
    {
      id: 'no-mac-home',
      ok: complete && (one('users') === 'absent' || usersExplained) && one('mntmac') === 'empty',
      detail:
        (one('users') === 'absent' || usersExplained) && one('mntmac') === 'empty'
          ? '/Users and /mnt/mac are not visible'
          : [one('users') !== 'absent' && '/Users exists', one('mntmac') !== 'empty' && '/mnt/mac is not empty']
              .filter(Boolean)
              .join(' and '),
    },
    {
      id: 'no-host-commands',
      ok: complete && one('maccmd') !== 'works' && one('maccmd') !== undefined,
      detail:
        one('maccmd') === 'works' ? 'The `mac` command can run programs on the host' : 'Host commands are blocked',
    },
    {
      id: 'no-ssh-agent',
      ok: complete && one('sshagent') === 'absent',
      detail: one('sshagent') === 'absent' ? 'No SSH agent is forwarded' : 'An SSH agent socket is forwarded',
    },
  ];

  return { ok: checks.every((c) => c.ok), checkedAt, hostMounts, checks };
}

/** /proc/self/mountinfo escapes space, tab, newline and backslash as octal. */
function unescapeMountPath(path: string): string {
  return path.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}
