import type { ProcessRunner, SshConfigInspector } from '@hostbridge/core';

/** The Mac's effective OpenSSH client config for a host (`ssh -G`, which connects nowhere). */
export class OpenSshConfig implements SshConfigInspector {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly env: Record<string, string>,
    private readonly ssh = 'ssh',
  ) {}

  async effective(host: string): Promise<Map<string, string[]>> {
    if (!/^[A-Za-z0-9._-]+(@[A-Za-z0-9._-]+)?$/.test(host)) throw new Error(`invalid ssh host ${host}`);
    const r = await this.runner.run([this.ssh, '-G', host], { env: this.env, timeoutMs: 10_000 });
    if (r.exitCode !== 0) throw new Error(`ssh -G ${host} failed: ${r.stderr.trim().slice(0, 300)}`);
    return parseSshG(r.stdout);
  }
}

/** `key value…` per line; keys lower case, repeated keys collected. */
export function parseSshG(text: string): Map<string, string[]> {
  const config = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(.*)$/.exec(line.trim());
    if (!m?.[1] || m[2] === undefined) continue;
    const key = m[1].toLowerCase();
    config.set(key, [...(config.get(key) ?? []), m[2]]);
  }
  return config;
}
