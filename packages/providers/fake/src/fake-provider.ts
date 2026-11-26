import type {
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
}

/**
 * In-memory SandboxProvider. Used by unit tests, the contract suite and
 * `HB_PROVIDER=fake` for UI development without OrbStack.
 */
export class FakeSandboxProvider implements SandboxProvider {
  readonly id = 'fake';
  readonly machines = new Map<string, FakeMachine>();
  readonly calls: string[] = [];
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

  async exec(ref: SandboxRef, argv: readonly string[], _opts?: ExecOpts): Promise<ExecResult> {
    this.#maybeFail('exec');
    const m = this.#get(ref);
    if (!m.running) throw new SandboxProviderError(`${ref.name} is not running`);
    if (argv[3] === 'hb-isolation-probe') return { exitCode: 0, stdout: this.#probe(m, argv[4] ?? ''), stderr: '' };
    if (argv[0] === 'echo') return { exitCode: 0, stdout: `${argv.slice(1).join(' ')}\n`, stderr: '' };
    if (argv[0] === 'true') return { exitCode: 0, stdout: '', stderr: '' };
    if (argv[0] === 'false') return { exitCode: 1, stdout: '', stderr: '' };
    return { exitCode: 127, stdout: '', stderr: `${argv[0]}: command not found` };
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
