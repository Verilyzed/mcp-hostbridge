import type { ProcessRunner, ProcessRunResult, SandboxSpec } from '@hostbridge/core';
import { describe, expect, it } from 'vitest';
import { OrbStackProvider, parseOrbList } from '../src';

type Reply = Partial<ProcessRunResult> | ((argv: readonly string[]) => Partial<ProcessRunResult>);

function scriptedWithStdin() {
  const calls: string[][] = [];
  const stdins: (string | undefined)[] = [];
  const runner: ProcessRunner = {
    async run(argv, opts) {
      calls.push([...argv]);
      stdins.push(opts?.stdin);
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false };
    },
  };
  return { runner, calls, stdins };
}

/** Scripted runner: answers by the orbctl subcommand, records every argv. */
function scripted(replies: Record<string, Reply | Reply[]>) {
  const calls: string[][] = [];
  const runner: ProcessRunner = {
    async run(argv) {
      calls.push([...argv]);
      const key = argv[1] ?? '';
      const entry = replies[key];
      const reply = Array.isArray(entry) ? (entry.length > 1 ? entry.shift() : entry[0]) : entry;
      const value = typeof reply === 'function' ? reply(argv) : (reply ?? {});
      return { exitCode: 0, stdout: '', stderr: '', timedOut: false, truncated: false, ...value };
    },
  };
  return { runner, calls };
}

const isolatedMachine = (over: Record<string, unknown> = {}) => ({
  id: '01JABCDEF0123456789ABCDEFG',
  name: 'hb-shop',
  state: 'stopped',
  config: {
    isolated: true,
    isolate_network: true,
    forward_ssh_agent: false,
    mounts: [{ source: '/Users/dev/shop', destination: '/workspace' }],
  },
  ...over,
});

const spec: SandboxSpec = {
  name: 'hb-shop',
  image: 'ubuntu',
  mounts: [{ hostPath: '/Users/dev/shop', guestPath: '/workspace' }],
  isolateNetwork: true,
};

describe('OrbStackProvider', () => {
  it('creates an isolated machine that mounts only the project at /workspace', async () => {
    const { runner, calls } = scripted({
      create: {},
      list: { stdout: JSON.stringify([isolatedMachine()]) },
    });
    const ref = await new OrbStackProvider(runner).create(spec);

    expect(calls[0]).toEqual([
      'orbctl',
      'create',
      '--isolated',
      '--isolate-network',
      '--mount',
      '/Users/dev/shop:/workspace',
      'ubuntu',
      'hb-shop',
    ]);
    expect(ref).toEqual({ providerId: 'orbstack', id: '01JABCDEF0123456789ABCDEFG', name: 'hb-shop' });
  });

  it('deletes the machine again if OrbStack did not apply isolation', async () => {
    const leaky = isolatedMachine({
      config: { isolated: false, mounts: [{ source: '/Users/dev/shop', destination: '/workspace' }] },
    });
    const { runner, calls } = scripted({ create: {}, list: { stdout: JSON.stringify([leaky]) }, delete: {} });
    await expect(new OrbStackProvider(runner).create(spec)).rejects.toThrow(/not isolated/);
    expect(calls.some((c) => c[1] === 'delete' && c.includes('--force'))).toBe(true);
  });

  it('rejects mount paths that the orbctl mount syntax cannot carry', async () => {
    const { runner, calls } = scripted({});
    const bad = { ...spec, mounts: [{ hostPath: '/Users/dev/a,b', guestPath: '/workspace' }] };
    await expect(new OrbStackProvider(runner).create(bad)).rejects.toThrow(/cannot mount/);
    expect(calls).toEqual([]);
  });

  it('rejects names that are not hostname-safe', async () => {
    const { runner } = scripted({});
    await expect(new OrbStackProvider(runner).create({ ...spec, name: 'Bad Name' })).rejects.toThrow(/Invalid/);
  });

  it('passes exec argv straight to orbctl run, addressing the machine by id', async () => {
    const { runner, calls } = scripted({ run: { stdout: 'hi\n' } });
    const provider = new OrbStackProvider(runner);
    const r = await provider.exec({ providerId: 'orbstack', id: 'ID1', name: 'hb-x' }, ['echo', 'a b; rm -rf /'], {
      cwd: '/workspace',
      user: 'dev',
    });
    expect(r.stdout).toBe('hi\n');
    expect(calls[0]).toEqual([
      'orbctl',
      'run',
      '--machine',
      'ID1',
      '--user',
      'dev',
      '--workdir',
      '/workspace',
      'echo',
      'a b; rm -rf /',
    ]);
  });

  it('passes stdin through exec and spawns long-running processes via orbctl run', async () => {
    const { runner, calls, stdins } = scriptedWithStdin();
    const spawned: string[][] = [];
    const provider = new OrbStackProvider(runner, {
      spawner: {
        spawn: (argv) => {
          spawned.push([...argv]);
          return { writeLine: () => true, onLine: () => {}, onStderr: () => {}, onExit: () => {}, kill: () => {} };
        },
      },
    });
    const ref = { providerId: 'orbstack', id: 'ID1', name: 'hb-x' };
    await provider.exec(ref, ['/bin/sh', '-c', 'cat > f'], { user: 'root', stdin: 'data' });
    provider.spawn(ref, ['/opt/hostbridge/node/bin/node', '/opt/hostbridge/guest.js', 'relay'], { user: 'dev' });
    expect(calls[0]?.slice(0, 6)).toEqual(['orbctl', 'run', '--machine', 'ID1', '--user', 'root']);
    expect(stdins[0]).toBe('data');
    expect(spawned[0]).toEqual([
      'orbctl',
      'run',
      '--machine',
      'ID1',
      '--user',
      'dev',
      '/opt/hostbridge/node/bin/node',
      '/opt/hostbridge/guest.js',
      'relay',
    ]);
  });

  it('maps list state to status, and missing machines to "missing"', async () => {
    const { runner } = scripted({ list: { stdout: JSON.stringify([isolatedMachine({ state: 'running' })]) } });
    const p = new OrbStackProvider(runner);
    expect(await p.status({ providerId: 'orbstack', id: '01JABCDEF0123456789ABCDEFG', name: 'hb-shop' })).toBe(
      'running',
    );
    expect(await p.status({ providerId: 'orbstack', id: 'gone', name: 'hb-gone' })).toBe('missing');
  });

  it('remove is idempotent', async () => {
    const { runner, calls } = scripted({ list: { stdout: '[]' } });
    await new OrbStackProvider(runner).remove({ providerId: 'orbstack', id: 'gone', name: 'hb-gone' });
    expect(calls.map((c) => c[1])).toEqual(['list']);
  });

  it('surfaces orbctl failures with stderr', async () => {
    const { runner } = scripted({ create: { exitCode: 1, stderr: 'image not found' } });
    await expect(new OrbStackProvider(runner).create(spec)).rejects.toThrow(/image not found/);
  });

  it('detect() is false when orbctl is missing or not running', async () => {
    const missing: ProcessRunner = {
      run: async () => {
        throw new Error('ENOENT');
      },
    };
    expect(await new OrbStackProvider(missing).detect()).toBe(false);
    const stopped = scripted({ status: { exitCode: 1, stdout: 'Stopped' } });
    expect(await new OrbStackProvider(stopped.runner).detect()).toBe(false);
    const running = scripted({ status: { stdout: 'Running\n' } });
    expect(await new OrbStackProvider(running.runner).detect()).toBe(true);
  });

  it('builds the terminal attach command', () => {
    const { runner } = scripted({});
    expect(
      new OrbStackProvider(runner).attachArgv({ providerId: 'orbstack', id: 'x', name: 'hb-shop' }, '/workspace', [
        'claude',
      ]),
    ).toEqual(['orb', '-m', 'hb-shop', '-w', '/workspace', 'claude']);
  });
});

describe('parseOrbList', () => {
  it('accepts empty output and both mount key spellings', () => {
    expect(parseOrbList('')).toEqual([]);
    expect(parseOrbList('null')).toEqual([]);
    const [m] = parseOrbList(
      JSON.stringify([{ id: 'a', name: 'b', state: 'running', config: { mounts: [{ source: '/x', target: '/y' }] } }]),
    );
    expect(m?.config?.mounts).toEqual([{ source: '/x', destination: '/y' }]);
  });

  it('rejects malformed output', () => {
    expect(() => parseOrbList('[{"name":1}]')).toThrow();
  });
});
