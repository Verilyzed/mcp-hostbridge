import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { isolationProbeArgv, parseIsolationProbe } from '../src';

const at = '2026-01-01T00:00:00.000Z';
const clean = ['probe=v1', 'mount=/workspace', 'users=absent', 'mntmac=empty', 'maccmd=blocked', 'sshagent=absent', 'workspace=dir', 'end=v1'];

const MOUNTED = { workspace: '/workspace', hostMounts: ['/workspace'] };
const ISOLATED = { workspace: '/workspace', hostMounts: [] };

describe('parseIsolationProbe', () => {
  it('passes a sandbox that only sees /workspace', () => {
    const r = parseIsolationProbe(clean.join('\n'), MOUNTED, at);
    expect(r.ok).toBe(true);
    expect(r.hostMounts).toEqual(['/workspace']);
  });

  it('fails closed on empty or truncated output', () => {
    expect(parseIsolationProbe('', MOUNTED, at).ok).toBe(false);
    expect(parseIsolationProbe(clean.slice(0, -1).join('\n'), MOUNTED, at).ok).toBe(false);
  });

  it.each([
    ['mount=/mnt/mac/Users/dev', 'only-workspace-shared'],
    ['users=present', 'no-mac-home'],
    ['maccmd=works', 'no-host-commands'],
    ['sshagent=present', 'no-ssh-agent'],
  ])('flags %s', (line, check) => {
    const key = line.split('=')[0] as string;
    const lines = key === 'mount' ? [...clean, line] : clean.map((l) => (l.startsWith(`${key}=`) ? line : l));
    const r = parseIsolationProbe(lines.join('\n'), MOUNTED, at);
    expect(r.ok).toBe(false);
    expect(r.checks.find((c) => c.id === check)?.ok).toBe(false);
  });

  it('requires the workspace itself to be mounted', () => {
    const lines = clean.filter((l) => l !== 'mount=/workspace');
    const r = parseIsolationProbe(lines.join('\n'), MOUNTED, at);
    expect(r.checks.find((c) => c.id === 'workspace-mounted')?.ok).toBe(false);
  });

  it('isolated mode: passes only with no host folder at all', () => {
    const own = clean.filter((l) => l !== 'mount=/workspace');
    const r = parseIsolationProbe(own.join('\n'), ISOLATED, at);
    expect(r.ok).toBe(true);
    expect(r.checks.map((c) => c.id)).toContain('no-host-folders');
    const shared = parseIsolationProbe(clean.join('\n'), ISOLATED, at);
    expect(shared.ok).toBe(false);
    expect(shared.checks.find((c) => c.id === 'workspace-not-shared')?.ok).toBe(false);
    const leak = parseIsolationProbe([...own, 'mount=/Users/dev/.ssh'].join('\n'), ISOLATED, at);
    expect(leak.checks.find((c) => c.id === 'no-host-folders')?.ok).toBe(false);
  });

  it('decodes escaped mount paths', () => {
    const r = parseIsolationProbe([...clean, 'mount=/mnt/my\\040folder'].join('\n'), MOUNTED, at);
    expect(r.hostMounts).toContain('/mnt/my folder');
  });
});

// The script itself, run by a real /bin/sh on Linux (the sandbox OS).
describe.runIf(process.platform === 'linux')('probe script on this Linux machine', () => {
  it('runs to the end and produces parseable output', () => {
    const argv = isolationProbeArgv('/workspace');
    const out = execFileSync(argv[0] as string, argv.slice(1), { encoding: 'utf8' });
    const r = parseIsolationProbe(out, MOUNTED, at);
    expect(r.checks.find((c) => c.id === 'probe-complete')?.ok).toBe(true);
    for (const key of ['users=', 'mntmac=', 'maccmd=', 'sshagent=', 'workspace=']) expect(out).toContain(key);
  });

  it('treats the guest path as data, not shell code', () => {
    const argv = isolationProbeArgv('/workspace"; echo injected=yes; "');
    const out = execFileSync(argv[0] as string, argv.slice(1), { encoding: 'utf8' });
    expect(out).not.toContain('injected=yes');
  });
});
