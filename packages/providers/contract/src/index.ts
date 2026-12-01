import { isolationProbeArgv, parseIsolationProbe, type SandboxProvider, WORKSPACE_GUEST_PATH } from '@hostbridge/core';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

export interface ContractTarget {
  provider: SandboxProvider;
  /** An existing, disposable host folder to mount at /workspace. */
  hostFolder: string;
  /** Unique sandbox name for this run, e.g. `hb-contract-<random>`. */
  sandboxName: string;
  image: string;
}

/**
 * The shared contract every SandboxProvider must pass. A provider is done when
 * this suite is green against it. Tests run in order and share one sandbox.
 */
export function sandboxProviderContract(label: string, setup: () => Promise<ContractTarget>): void {
  describe(`SandboxProvider contract: ${label}`, () => {
    let target: ContractTarget;
    let ref: Awaited<ReturnType<SandboxProvider['create']>> | undefined;

    afterAll(async () => {
      if (target && ref) await target.provider.remove(ref).catch(() => {});
    });

    it('is detected and supports exclusive mounts', async () => {
      target = await setup();
      expect(await target.provider.detect()).toBe(true);
      expect(target.provider.capabilities().exclusiveMounts).toBe(true);
    });

    it('creates a sandbox that appears in list()', async () => {
      ref = await target.provider.create({
        name: target.sandboxName,
        image: target.image,
        mounts: [{ hostPath: target.hostFolder, guestPath: WORKSPACE_GUEST_PATH }],
        isolateNetwork: true,
      });
      expect(ref.providerId).toBe(target.provider.id);
      expect(ref.name).toBe(target.sandboxName);
      const listed = await target.provider.list();
      expect(listed.map((r) => r.id)).toContain(ref.id);
    });

    it('starts and reports running', async () => {
      if (!ref) throw new Error('no sandbox');
      if ((await target.provider.status(ref)) !== 'running') await target.provider.start(ref);
      expect(await target.provider.status(ref)).toBe('running');
    });

    it('executes argv inside the sandbox', async () => {
      if (!ref) throw new Error('no sandbox');
      const r = await target.provider.exec(ref, ['echo', 'hello', 'world']);
      expect(r.exitCode).toBe(0);
      expect(r.stdout.trim()).toBe('hello world');
    });

    it('sees only /workspace from the host', async () => {
      if (!ref) throw new Error('no sandbox');
      const r = await target.provider.exec(ref, isolationProbeArgv(WORKSPACE_GUEST_PATH), { cwd: '/' });
      const expected = { workspace: WORKSPACE_GUEST_PATH, hostMounts: [WORKSPACE_GUEST_PATH] };
      const report = parseIsolationProbe(r.stdout, expected, new Date().toISOString());
      expect(report.checks.filter((c) => !c.ok)).toEqual([]);
      expect(report.hostMounts).toEqual([WORKSPACE_GUEST_PATH]);
    });

    it('streams binary stdin and stdout through host files (git bundles)', async () => {
      if (!ref) throw new Error('no sandbox');
      const dir = mkdtempSync(join(tmpdir(), 'hb-contract-'));
      try {
        const bytes = Buffer.from(Array.from({ length: 70_000 }, (_, i) => (i * 7) % 256));
        writeFileSync(join(dir, 'in'), bytes);
        const r = await target.provider.exec(ref, ['cat'], { stdinFile: join(dir, 'in'), stdoutFile: join(dir, 'out') });
        expect(r.exitCode).toBe(0);
        expect(readFileSync(join(dir, 'out')).equals(bytes)).toBe(true);
        const capped = await target.provider.exec(ref, ['cat'], {
          stdinFile: join(dir, 'in'),
          stdoutFile: join(dir, 'capped'),
          maxStdoutBytes: 1000,
        });
        expect(capped.truncated).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('creates an isolated-mode sandbox with no host folder at all', async () => {
      const isolated = await target.provider.create({ name: `${target.sandboxName}-iso`, image: target.image, mounts: [], isolateNetwork: true });
      try {
        if ((await target.provider.status(isolated)) !== 'running') await target.provider.start(isolated);
        const r = await target.provider.exec(isolated, isolationProbeArgv(WORKSPACE_GUEST_PATH), { cwd: '/' });
        const report = parseIsolationProbe(r.stdout, { workspace: WORKSPACE_GUEST_PATH, hostMounts: [] }, new Date().toISOString());
        expect(report.checks.filter((c) => !c.ok)).toEqual([]);
        expect(report.hostMounts).toEqual([]);
      } finally {
        await target.provider.remove(isolated);
      }
    });

    it('keeps a spawned process connected over stdio', async () => {
      if (!ref) throw new Error('no sandbox');
      const child = target.provider.spawn(ref, ['cat']);
      const echoed = new Promise<string>((resolve) => child.onLine(resolve));
      child.writeLine('{"hello":"sandbox"}');
      expect(await echoed).toBe('{"hello":"sandbox"}');
      const exited = new Promise<number | null>((resolve) => child.onExit(resolve));
      child.kill();
      await exited;
    });

    it('stops', async () => {
      if (!ref) throw new Error('no sandbox');
      await target.provider.stop(ref);
      expect(await target.provider.status(ref)).toBe('stopped');
    });

    it('removes, and removing again succeeds', async () => {
      if (!ref) throw new Error('no sandbox');
      await target.provider.remove(ref);
      expect(await target.provider.status(ref)).toBe('missing');
      await target.provider.remove(ref);
      ref = undefined;
    });
  });
}
