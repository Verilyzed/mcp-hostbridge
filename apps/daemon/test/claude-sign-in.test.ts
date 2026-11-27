import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ok } from '@hostbridge/core';
import { afterAll, describe, expect, it } from 'vitest';
import { ClaudeSignIn } from '../src/adapters/claude-sign-in';
import { baseEnv } from '../src/adapters/process-runner';

const dir = mkdtempSync(join(tmpdir(), 'hb-signin-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in for `claude setup-token`, printing like a terminal UI would. */
function fakeClaude(name: string, body: string): string {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const TOKEN = `sk-ant-oat01-${'a'.repeat(40)}_-XYZ`;

async function until<T>(fn: () => T | undefined, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function flow(script: string) {
  const saved: string[] = [];
  const signIn = new ClaudeSignIn({
    argv: [process.execPath, script],
    env: baseEnv(),
    save: async (secret) => {
      saved.push(secret);
      return ok({ configured: true, kind: 'oauth' as const, setAt: 'now', hint: secret.slice(-4) });
    },
  });
  return { signIn, saved };
}

describe('ClaudeSignIn', () => {
  it('saves the token printed after the browser sign-in, even when the terminal wraps it', async () => {
    const script = fakeClaude(
      'wrapped.js',
      `process.stdout.write('\\u001b[2mBrowser didn\\'t open? Use the url below\\u001b[0m\\r\\nhttps://claude.ai/oauth/authorize?code=true&x=1\\r\\n');
setTimeout(() => process.stdout.write('\\u001b[32m✓ Long-lived token created:\\u001b[0m\\r\\n${TOKEN.slice(0, 30)}\\r\\n${TOKEN.slice(30)}\\r\\n'), 50);
setTimeout(() => {}, 5000);`,
    );
    const { signIn, saved } = flow(script);
    expect(signIn.start().state).toBe('running');
    await until(() => signIn.status().url);
    expect(signIn.status().url).toBe('https://claude.ai/oauth/authorize?code=true&x=1');
    await until(() => signIn.status().state === 'done' || undefined);
    expect(saved).toEqual([TOKEN]);
    expect(JSON.stringify(signIn.status())).not.toContain('sk-ant');
  });

  it('forwards the code from the browser when claude asks for it', async () => {
    const script = fakeClaude(
      'code.js',
      `process.stdout.write('Paste code here if prompted > ');
process.stdin.on('data', (d) => { if (String(d).trim() === 'abc#123') process.stdout.write('\\n${TOKEN}\\n'); else process.exit(3); });`,
    );
    const { signIn, saved } = flow(script);
    signIn.start();
    await until(() => signIn.status().needsCode || undefined);
    expect(signIn.submitCode('not a code!').error).toMatch(/does not look like/);
    signIn.submitCode('abc#123');
    await until(() => signIn.status().state === 'done' || undefined);
    expect(saved).toEqual([TOKEN]);
  });

  it('reports a missing claude and an exit without a token', async () => {
    const missing = new ClaudeSignIn({ argv: [join(dir, 'nope')], env: baseEnv(), save: async () => ok({} as never) });
    missing.start();
    await until(() => missing.status().state === 'failed' || undefined);
    expect(missing.status().error).toMatch(/Could not start claude|not installed/);

    const quits = flow(fakeClaude('quits.js', `console.log('Error: not logged in'); process.exit(1);`));
    quits.signIn.start();
    await until(() => quits.signIn.status().state === 'failed' || undefined);
    expect(quits.signIn.status().error).toMatch(/ended without a token: Error: not logged in/);
  });

  it('can be cancelled and started again', async () => {
    const { signIn } = flow(fakeClaude('hangs.js', `setTimeout(() => {}, 60000);`));
    signIn.start();
    expect(signIn.cancel().state).toBe('idle');
    expect(signIn.start().state).toBe('running');
    signIn.cancel();
  });
});
