import {
  type ExecOpts,
  type ExecResult,
  type LineProcess,
  type ProcessSpawner,
  type ProcessRunner,
  type ProcessRunResult,
  type SandboxCapabilities,
  type SandboxProvider,
  SandboxProviderError,
  type SandboxRef,
  type SandboxSpec,
  type SandboxStatus,
  type RemoteEditorAccess,
  type TerminalAccess,
} from '@hostbridge/core';
import { type OrbMachine, parseOrbList } from './orb-list';

export interface OrbStackOptions {
  /** Path or name of the `orbctl` binary. */
  orbctl?: string;
  /** Minimal environment for orbctl; it needs HOME to find its socket. */
  env?: Record<string, string>;
  /** Needed for `spawn` (the long-running relay). */
  spawner?: ProcessSpawner;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
// orbctl's mount syntax is `SRC[:DEST]` joined by commas, so these can't be carried safely.
const UNSAFE_MOUNT_CHARS = /[,:\u0000-\u001f\u007f]/;

/**
 * SandboxProvider for OrbStack Linux machines. Mounted-mode machines are always
 * created with `--isolated` (no /mnt/mac, no `mac` command, no host network,
 * no SSH agent) plus one `--mount <project>:/workspace`.
 * See https://docs.orbstack.dev/machines/isolated
 */
export class OrbStackProvider implements SandboxProvider, TerminalAccess, RemoteEditorAccess {
  readonly id = 'orbstack';
  readonly #orbctl: string;
  readonly #env: Record<string, string> | undefined;
  readonly #spawner: ProcessSpawner | undefined;

  constructor(
    private readonly runner: ProcessRunner,
    options: OrbStackOptions = {},
  ) {
    this.#orbctl = options.orbctl ?? 'orbctl';
    this.#env = options.env;
    this.#spawner = options.spawner;
  }

  capabilities(): SandboxCapabilities {
    return { exclusiveMounts: true, networkPolicy: true, snapshots: false };
  }

  async detect(): Promise<boolean> {
    try {
      const r = await this.#run(['status'], 10_000);
      return r.exitCode === 0 && /running/i.test(r.stdout);
    } catch {
      return false;
    }
  }

  async create(spec: SandboxSpec): Promise<SandboxRef> {
    if (!NAME.test(spec.name)) throw new SandboxProviderError(`Invalid machine name: ${spec.name}`);
    if (!/^[a-z0-9][a-z0-9.:_-]*$/i.test(spec.image)) throw new SandboxProviderError(`Invalid image: ${spec.image}`);
    const mountArgs = spec.mounts.flatMap((m) => {
      if (!m.hostPath.startsWith('/') || !m.guestPath.startsWith('/')) {
        throw new SandboxProviderError('Mount paths must be absolute');
      }
      if (UNSAFE_MOUNT_CHARS.test(m.hostPath) || UNSAFE_MOUNT_CHARS.test(m.guestPath)) {
        throw new SandboxProviderError(
          `OrbStack cannot mount a path containing ",", ":" or control characters: ${m.hostPath}`,
        );
      }
      return ['--mount', `${m.hostPath}:${m.guestPath}`];
    });
    const argv = [
      'create',
      '--isolated',
      ...(spec.isolateNetwork ? ['--isolate-network'] : []),
      ...mountArgs,
      spec.image,
      spec.name,
    ];
    await this.#check(argv, 600_000);

    const machine = (await this.#machines()).find((m) => m.name === spec.name);
    if (!machine) throw new SandboxProviderError(`orbctl create succeeded but ${spec.name} is not listed`);
    const ref = toRef(machine);
    // Fail closed: if OrbStack did not apply the isolation we asked for, the machine goes away again.
    const problem = configProblem(machine, spec);
    if (problem) {
      await this.remove(ref).catch(() => {});
      throw new SandboxProviderError(`OrbStack did not apply the requested isolation: ${problem}`);
    }
    return ref;
  }

  async start(ref: SandboxRef): Promise<void> {
    await this.#check(['start', ref.id], 300_000);
  }

  async stop(ref: SandboxRef): Promise<void> {
    if ((await this.status(ref)) !== 'running') return;
    await this.#check(['stop', ref.id], 120_000);
  }

  async remove(ref: SandboxRef): Promise<void> {
    if ((await this.status(ref)) === 'missing') return;
    await this.#check(['delete', '--force', ref.id], 300_000);
  }

  async exec(ref: SandboxRef, argv: readonly string[], opts: ExecOpts = {}): Promise<ExecResult> {
    if (argv.length === 0) throw new SandboxProviderError('exec needs a program');
    const r = await this.#run(
      [
        'run',
        '--machine',
        ref.id,
        ...(opts.user ? ['--user', opts.user] : []),
        ...(opts.cwd ? ['--workdir', opts.cwd] : []),
        ...argv,
      ],
      opts.timeoutMs ?? 60_000,
      opts,
    );
    if (r.timedOut) throw new SandboxProviderError(`Command timed out in ${ref.name}`);
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, truncated: r.truncated };
  }

  spawn(ref: SandboxRef, argv: readonly string[], opts: { user?: string } = {}): LineProcess {
    if (!this.#spawner) throw new SandboxProviderError('OrbStackProvider was created without a process spawner');
    if (argv.length === 0) throw new SandboxProviderError('spawn needs a program');
    return this.#spawner.spawn(
      [this.#orbctl, 'run', '--machine', ref.id, ...(opts.user ? ['--user', opts.user] : []), ...argv],
      this.#env ? { env: this.#env } : {},
    );
  }

  async status(ref: SandboxRef): Promise<SandboxStatus> {
    const machine = (await this.#machines()).find((m) => m.id === ref.id);
    if (!machine) return 'missing';
    if (machine.state === 'running') return 'running';
    if (machine.state === 'stopped') return 'stopped';
    return 'unknown';
  }

  async list(): Promise<SandboxRef[]> {
    return (await this.#machines()).map(toRef);
  }

  /** OrbStack's ssh config (included in ~/.ssh/config) answers `<machine>@orb`, also for isolated machines. */
  sshHost(ref: SandboxRef): string {
    if (!NAME.test(ref.name)) throw new SandboxProviderError(`Invalid machine name: ${ref.name}`);
    return `${ref.name}@orb`;
  }

  attachArgv(ref: SandboxRef, cwd: string, command: readonly string[], user?: string): string[] {
    return ['orb', '-m', ref.name, ...(user ? ['-u', user] : []), '-w', cwd, ...command];
  }

  async #machines(): Promise<OrbMachine[]> {
    const r = await this.#check(['list', '--format', 'json'], 30_000);
    try {
      return parseOrbList(r.stdout);
    } catch (e) {
      throw new SandboxProviderError(`Unexpected output from orbctl list: ${(e as Error).message}`);
    }
  }

  async #check(args: string[], timeoutMs: number): Promise<ProcessRunResult> {
    const r = await this.#run(args, timeoutMs);
    if (r.timedOut || r.exitCode !== 0) {
      const why = r.timedOut ? 'timed out' : `exited with ${r.exitCode}`;
      throw new SandboxProviderError(`orbctl ${args[0]} ${why}: ${(r.stderr || r.stdout).trim().slice(0, 500)}`, {
        argv: [this.#orbctl, ...args],
        exitCode: r.exitCode,
        stderr: r.stderr,
      });
    }
    return r;
  }

  /** Runs orbctl; `io` streams stdin/stdout from/to host files for binary data (git bundles). */
  #run(args: string[], timeoutMs: number, io: Pick<ExecOpts, 'stdin' | 'stdinFile' | 'stdoutFile' | 'maxStdoutBytes'> = {}): Promise<ProcessRunResult> {
    return this.runner.run([this.#orbctl, ...args], {
      timeoutMs,
      ...(io.stdin !== undefined ? { stdin: io.stdin } : {}),
      ...(io.stdinFile !== undefined ? { stdinFile: io.stdinFile } : {}),
      ...(io.stdoutFile !== undefined ? { stdoutFile: io.stdoutFile } : {}),
      maxOutputBytes: io.stdoutFile !== undefined && io.maxStdoutBytes !== undefined ? io.maxStdoutBytes : 4 * 1024 * 1024,
      ...(this.#env ? { env: this.#env } : {}),
    });
  }
}

function toRef(machine: OrbMachine): SandboxRef {
  return { providerId: 'orbstack', id: machine.id, name: machine.name };
}

/** Compares what `orbctl list` reports with what was requested. */
export function configProblem(machine: OrbMachine, spec: SandboxSpec): string | null {
  const config = machine.config;
  if (!config) return 'the machine reports no configuration';
  if (config.isolated !== true) return 'the machine is not isolated';
  if (config.forward_ssh_agent === true) return 'the SSH agent is forwarded';
  if (spec.isolateNetwork && config.isolate_network !== true) return 'the network is not isolated';
  const want = spec.mounts.map((m) => `${m.hostPath}:${m.guestPath}`).sort();
  const have = (config.mounts ?? []).map((m) => `${m.source}:${m.destination ?? `/mnt/mac${m.source}`}`).sort();
  if (JSON.stringify(want) !== JSON.stringify(have)) {
    return `mounts are [${have.join(', ')}], expected [${want.join(', ')}]`;
  }
  return null;
}
