import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { ProcessRunner, SecretStore } from '@hostbridge/core';

const SERVICE = 'HostBridge';
const NAME = /^[a-z0-9-]{1,64}$/;
/** `security` exits with 44 when an item does not exist. */
const NOT_FOUND = 44;

function checkName(name: string): void {
  if (!NAME.test(name)) throw new Error(`invalid secret name: ${name}`);
}

/**
 * macOS login Keychain through `/usr/bin/security`. Values are stored base64-encoded
 * and written through `security -i` on stdin, so they never appear in a process list.
 */
export class KeychainSecretStore implements SecretStore {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly env: Record<string, string>,
    private readonly security = '/usr/bin/security',
  ) {}

  async get(name: string): Promise<string | null> {
    checkName(name);
    const r = await this.runner.run([this.security, 'find-generic-password', '-s', SERVICE, '-a', name, '-w'], {
      env: this.env,
      timeoutMs: 15_000,
    });
    if (r.exitCode === NOT_FOUND) return null;
    if (r.exitCode !== 0) throw new Error(`Keychain read failed (${r.exitCode}): ${r.stderr.trim()}`);
    return Buffer.from(r.stdout.trim(), 'base64').toString('utf8');
  }

  async set(name: string, value: string): Promise<void> {
    checkName(name);
    const encoded = Buffer.from(value, 'utf8').toString('base64');
    const r = await this.runner.run([this.security, '-i'], {
      env: this.env,
      timeoutMs: 15_000,
      stdin: `add-generic-password -U -s ${SERVICE} -a ${name} -w ${encoded}\n`,
    });
    // `security -i` reports command errors on stderr but may still exit 0.
    if (r.exitCode !== 0 || r.stderr.trim()) throw new Error(`Keychain write failed (${r.exitCode}): ${r.stderr.trim()}`);
  }

  async delete(name: string): Promise<void> {
    checkName(name);
    const r = await this.runner.run([this.security, 'delete-generic-password', '-s', SERVICE, '-a', name], {
      env: this.env,
      timeoutMs: 15_000,
    });
    if (r.exitCode !== 0 && r.exitCode !== NOT_FOUND) throw new Error(`Keychain delete failed (${r.exitCode}): ${r.stderr.trim()}`);
  }
}

/** Fallback for Linux dev machines: one JSON file, mode 0600. */
export class FileSecretStore implements SecretStore {
  constructor(private readonly file: string) {}

  #read(): Record<string, string> {
    if (!existsSync(this.file)) return {};
    return JSON.parse(readFileSync(this.file, 'utf8')) as Record<string, string>;
  }

  #write(data: Record<string, string>): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  async get(name: string) {
    checkName(name);
    return this.#read()[name] ?? null;
  }

  async set(name: string, value: string) {
    checkName(name);
    this.#write({ ...this.#read(), [name]: value });
  }

  async delete(name: string) {
    checkName(name);
    const data = this.#read();
    if (!(name in data)) return;
    delete data[name];
    this.#write(data);
  }
}
