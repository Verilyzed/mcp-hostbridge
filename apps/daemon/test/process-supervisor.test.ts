import { describe, expect, it } from 'vitest';
import { baseEnv, NodeProcessSupervisor } from '../src/adapters/process-runner';

const supervisor = new NodeProcessSupervisor();
const env = baseEnv();
const until = async (check: () => boolean, ms = 5000) => {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('NodeProcessSupervisor', () => {
  it('streams output, takes raw keys on stdin, and ends with the exit code', async () => {
    // Echo each key back, quit on q (like flutter run's key handler).
    const script = 'while IFS= read -r -n1 k; do [ "$k" = q ] && exit 3; printf "got %s\\n" "$k"; done';
    const p = supervisor.start(['bash', '-c', script], { cwd: '/', env });
    let out = '';
    let code: number | null | undefined;
    p.onOutput((t) => (out += t));
    p.onExit((c) => (code = c));
    expect(p.write('r')).toBe(true);
    await until(() => out.includes('got r'));
    p.write('q');
    await until(() => code !== undefined);
    expect(code).toBe(3);
    expect(p.write('r')).toBe(false);
  });

  it('stops the whole process group, children included', async () => {
    const p = supervisor.start(['bash', '-c', 'sleep 30 & echo child $!; wait'], { cwd: '/', env });
    let out = '';
    p.onOutput((t) => (out += t));
    await until(() => /child \d+/.test(out));
    const child = Number(/child (\d+)/.exec(out)?.[1]);
    await p.stop();
    await until(() => {
      try {
        process.kill(child, 0);
        return false;
      } catch {
        return true;
      }
    });
  });

  it('reports a missing program as exit 127 with ENOENT', async () => {
    const p = supervisor.start(['no-such-program-hb'], { cwd: '/', env });
    let out = '';
    let code: number | null | undefined;
    p.onOutput((t) => (out += t));
    p.onExit((c) => (code = c));
    await until(() => code !== undefined);
    expect(code).toBe(127);
    expect(out).toMatch(/ENOENT/);
  });
});
