import { readFileSync, writeFileSync } from 'node:fs';
import type {
  LineProcess,
  ProcessSpawner,
  ExecOpts,
  ExecResult,
  SandboxCapabilities,
  SandboxMount,
  SandboxProvider,
  SandboxRef,
  SandboxSpec,
  SandboxStatus,
} from '@hostbridge/core';
import { SandboxProviderError } from '@hostbridge/core';

interface FakeMachine {
  ref: SandboxRef;
  running: boolean;
  mounts: SandboxMount[];
}

export interface FakeProviderOptions {
  available?: boolean;
  exclusiveMounts?: boolean;
  /** Extra host folders every new machine sees, to simulate a leaky provider. */
  leakMounts?: string[];
  /** Simulates OrbStack's `mac` command being reachable. */
  hostCommands?: boolean;
  /** Fail the next call of the named operation once. */
  failOnce?: Partial<Record<'create' | 'start' | 'remove' | 'exec', string>>;
  /** Runs `spawn` argv as local processes (e.g. the guest relay under Node) instead of an echo stub. */
  spawner?: ProcessSpawner;
  /** Maps sandbox argv to local argv for `spawner`. */
  mapSpawnArgv?: (argv: readonly string[]) => string[];
  /** Environment for `spawner`; a function gives each machine its own (e.g. its own relay socket). */
  spawnEnv?: Record<string, string> | ((ref: SandboxRef) => Record<string, string>);
  /**
   * Answers `/bin/sh -c` scripts by name (e.g. `hb-git-status`); return
   * undefined to fall back to "recorded, exit 0". Lets tests and dev mode run
   * the isolated-mode git scripts for real in a local folder.
   */
  onScript?: (call: { name: string; argv: readonly string[]; opts: ExecOpts; machine: SandboxRef }) => ExecResult | undefined | Promise<ExecResult | undefined>;
}

/**
 * In-memory SandboxProvider. Used by unit tests, the contract suite and
 * `HB_PROVIDER=fake` for UI development without OrbStack.
 */
export class FakeSandboxProvider implements SandboxProvider {
  readonly id = 'fake';
  readonly machines = new Map<string, FakeMachine>();
  readonly calls: string[] = [];
  /** Scripts run through `/bin/sh -c`, with their stdin, in order. */
  readonly scripts: { name: string; user: string | undefined; stdin: string | undefined }[] = [];
  #seq = 0;

  constructor(public options: FakeProviderOptions = {}) {}

  async detect(): Promise<boolean> {
    return this.options.available ?? true;
  }

  capabilities(): SandboxCapabilities {
    return { exclusiveMounts: this.options.exclusiveMounts ?? true, networkPolicy: true, snapshots: false };
  }

  async create(spec: SandboxSpec): Promise<SandboxRef> {
    this.calls.push(`create ${spec.name}`);
    this.#maybeFail('create');
    if ([...this.machines.values()].some((m) => m.ref.name === spec.name)) {
      throw new SandboxProviderError(`machine ${spec.name} already exists`);
    }
    const ref: SandboxRef = { providerId: this.id, id: `fake-${++this.#seq}`, name: spec.name };
    const leaks = (this.options.leakMounts ?? []).map((p) => ({ hostPath: p, guestPath: p }));
    this.machines.set(ref.id, { ref, running: false, mounts: [...spec.mounts, ...leaks] });
    return ref;
  }

  async start(ref: SandboxRef): Promise<void> {
    this.calls.push(`start ${ref.name}`);
    this.#maybeFail('start');
    this.#get(ref).running = true;
  }

  async stop(ref: SandboxRef): Promise<void> {
    this.calls.push(`stop ${ref.name}`);
    const m = this.machines.get(ref.id);
    if (m) m.running = false;
  }

  async remove(ref: SandboxRef): Promise<void> {
    this.calls.push(`remove ${ref.name}`);
    this.#maybeFail('remove');
    this.machines.delete(ref.id);
  }

  async exec(ref: SandboxRef, argv: readonly string[], opts: ExecOpts = {}): Promise<ExecResult> {
    this.#maybeFail('exec');
    const m = this.#get(ref);
    if (!m.running) throw new SandboxProviderError(`${ref.name} is not running`);
    if (argv[3] === 'hb-isolation-probe') return { exitCode: 0, stdout: this.#probe(m, argv[4] ?? ''), stderr: '' };
    if (argv[0] === '/bin/sh' && argv[1] === '-c') {
      const name = argv[3] ?? '';
      this.scripts.push({ name, user: opts.user, stdin: opts.stdin });
      const answer = await this.options.onScript?.({ name, argv, opts, machine: ref });
      return answer ?? { exitCode: 0, stdout: '', stderr: '' };
    }
    if (argv[0] === 'id' && argv[1] === '-un') return { exitCode: 0, stdout: `${opts.user ?? 'dev'}\n`, stderr: '' };
    if (argv[0] === 'cat') return catLike(opts);
    if (argv[0] === 'echo') return { exitCode: 0, stdout: `${argv.slice(1).join(' ')}\n`, stderr: '' };
    if (argv[0] === 'true') return { exitCode: 0, stdout: '', stderr: '' };
    if (argv[0] === 'false') return { exitCode: 1, stdout: '', stderr: '' };
    return { exitCode: 127, stdout: '', stderr: `${argv[0]}: command not found` };
  }

  spawn(ref: SandboxRef, argv: readonly string[]): LineProcess {
    this.calls.push(`spawn ${ref.name} ${argv.join(' ')}`);
    const m = this.#get(ref);
    if (!m.running) throw new SandboxProviderError(`${ref.name} is not running`);
    if (this.options.spawner) {
      return this.options.spawner.spawn(
        this.options.mapSpawnArgv ? this.options.mapSpawnArgv(argv) : argv,
        this.options.spawnEnv ? { env: typeof this.options.spawnEnv === 'function' ? this.options.spawnEnv(ref) : this.options.spawnEnv } : {},
      );
    }
    return echoProcess();
  }

  async status(ref: SandboxRef): Promise<SandboxStatus> {
    const m = this.machines.get(ref.id);
    if (!m) return 'missing';
    return m.running ? 'running' : 'stopped';
  }

  async list(): Promise<SandboxRef[]> {
    return [...this.machines.values()].map((m) => m.ref);
  }

  #probe(m: FakeMachine, workspace: string): string {
    const lines = ['probe=v1', ...m.mounts.map((mount) => `mount=${mount.guestPath}`)];
    lines.push('users=absent', 'mntmac=empty');
    lines.push(this.options.hostCommands ? 'maccmd=works' : 'maccmd=absent');
    lines.push('sshagent=absent');
    lines.push(m.mounts.some((mount) => mount.guestPath === workspace) ? 'workspace=dir' : 'workspace=missing');
    lines.push('end=v1');
    return `${lines.join('\n')}\n`;
  }

  #get(ref: SandboxRef): FakeMachine {
    const m = this.machines.get(ref.id);
    if (!m) throw new SandboxProviderError(`machine ${ref.name} does not exist`);
    return m;
  }

  #maybeFail(op: keyof NonNullable<FakeProviderOptions['failOnce']>): void {
    const message = this.options.failOnce?.[op];
    if (message) {
      delete this.options.failOnce?.[op];
      throw new SandboxProviderError(message);
    }
  }
}

/** `cat` with the host-file stdio of ExecOpts, including the stdout cap. */
function catLike(opts: ExecOpts): ExecResult {
  const input = opts.stdinFile !== undefined ? readFileSync(opts.stdinFile) : Buffer.from(opts.stdin ?? '');
  if (opts.stdoutFile === undefined) return { exitCode: 0, stdout: input.toString('utf8'), stderr: '' };
  const max = opts.maxStdoutBytes ?? Number.POSITIVE_INFINITY;
  const truncated = input.length > max;
  writeFileSync(opts.stdoutFile, truncated ? input.subarray(0, max) : input);
  return truncated ? { exitCode: 137, stdout: '', stderr: '', truncated } : { exitCode: 0, stdout: '', stderr: '' };
}

/** A process that writes back every line it receives, like `cat`. */
function echoProcess(): LineProcess {
  const lineHandlers: ((line: string) => void)[] = [];
  const exitHandlers: ((code: number | null) => void)[] = [];
  let alive = true;
  return {
    writeLine(line) {
      if (!alive) return false;
      queueMicrotask(() => {
        for (const h of lineHandlers) h(line);
      });
      return true;
    },
    onLine: (h) => void lineHandlers.push(h),
    onStderr: () => {},
    onExit: (h) => void exitHandlers.push(h),
    kill() {
      if (!alive) return;
      alive = false;
      queueMicrotask(() => {
        for (const h of exitHandlers) h(null);
      });
    },
  };
}
