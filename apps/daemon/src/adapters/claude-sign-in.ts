import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import type { ClaudeLoginStatus, DomainError, Result } from '@hostbridge/core';

export interface SignInState {
  state: 'idle' | 'running' | 'done' | 'failed';
  /** The sign-in page, in case the browser did not open by itself. */
  url: string | null;
  /** `claude setup-token` asks for the code shown in the browser. */
  needsCode: boolean;
  error: string | null;
  startedAt: string | null;
}

export interface SignInOptions {
  /** argv that runs `claude setup-token` in a pseudo terminal. */
  argv: string[];
  env: Record<string, string>;
  timeoutMs?: number;
  save: (secret: string) => Promise<Result<ClaudeLoginStatus, DomainError>>;
}

const TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/;
const URL_RE = /https:\/\/[^\s"'<>]+/;
// CSI / OSC escape sequences and other control characters a terminal UI prints.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping terminal control output
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(\u0007|\u001b\\)|\u001b[@-Z\\-_]|[\u0000-\u0008\u000b-\u001f\u007f]/g;
const MAX_OUTPUT = 200_000;

/** The default argv: `script` gives `claude` the terminal it expects. */
export function setupTokenArgv(platform: NodeJS.Platform): string[] {
  return platform === 'darwin'
    ? ['/usr/bin/script', '-q', '/dev/null', 'claude', 'setup-token']
    : ['script', '-q', '-e', '-c', 'claude setup-token', '/dev/null'];
}

/**
 * Runs `claude setup-token` on the host for the *Sign in with Claude subscription*
 * button: the browser opens for the sign-in, and the printed token goes straight
 * to the Keychain. The token is never logged, kept in state, or sent to the UI.
 */
export class ClaudeSignIn {
  #child: ChildProcessWithoutNullStreams | null = null;
  #timer: NodeJS.Timeout | null = null;
  #output = '';
  #state: SignInState = { state: 'idle', url: null, needsCode: false, error: null, startedAt: null };

  constructor(private readonly opts: SignInOptions) {}

  status(): SignInState {
    return { ...this.#state };
  }

  start(): SignInState {
    if (this.#state.state === 'running') return this.status();
    this.#output = '';
    this.#state = { state: 'running', url: null, needsCode: false, error: null, startedAt: new Date().toISOString() };
    const [program, ...args] = this.opts.argv;
    if (!program) return this.#fail('No sign-in command configured');
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(program, args, { env: { ...this.opts.env, COLUMNS: '500', LINES: '50' }, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return this.#fail(`Could not start claude: ${(e as Error).message}`);
    }
    this.#child = child;
    child.stdin.on('error', () => {});
    const onData = (chunk: Buffer) => void this.#onOutput(chunk.toString('utf8'));
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (e) => {
      this.#cleanup();
      if (this.#state.state === 'running') this.#fail(`Could not start claude: ${e.message}`);
    });
    child.on('close', (code) => {
      this.#cleanup();
      if (this.#state.state !== 'running') return;
      const tail = this.#plain().trim().split('\n').filter(Boolean).at(-1) ?? '';
      this.#fail(
        code === 127 || /not found/i.test(tail)
          ? 'claude is not installed on this Mac (or not on the daemon PATH). Install Claude Code, or paste a token instead.'
          : `claude setup-token ended without a token${tail ? `: ${tail.slice(0, 200)}` : ''}`,
      );
    });
    this.#timer = setTimeout(() => {
      if (this.#state.state === 'running') {
        this.#fail('Sign-in timed out. Start it again, or paste a token from `claude setup-token`.');
        this.#child?.kill('SIGTERM');
      }
    }, this.opts.timeoutMs ?? 10 * 60_000);
    this.#timer.unref();
    return this.status();
  }

  /** The code from the browser, when `claude setup-token` asks for it. */
  submitCode(code: string): SignInState {
    if (this.#state.state !== 'running' || !this.#child) return this.status();
    const clean = code.trim();
    if (!/^[A-Za-z0-9_#-]{4,500}$/.test(clean)) {
      this.#state = { ...this.#state, error: 'That does not look like the code from the sign-in page' };
      return this.status();
    }
    this.#child.stdin.write(`${clean}\r`);
    // Look only at what comes after the code (the old prompt is still in the buffer).
    this.#output = '';
    this.#state = { ...this.#state, needsCode: false, error: null };
    return this.status();
  }

  cancel(): SignInState {
    if (this.#state.state === 'running') {
      this.#child?.kill('SIGTERM');
      this.#cleanup();
      this.#state = { ...this.#state, state: 'idle', needsCode: false };
    }
    return this.status();
  }

  #plain(): string {
    return this.#output.replace(ANSI, '').replace(/\r\n?/g, '\n');
  }

  async #onOutput(text: string): Promise<void> {
    if (this.#state.state !== 'running') return;
    this.#output = (this.#output + text).slice(-MAX_OUTPUT);
    const plain = this.#plain();
    // Terminal UIs wrap long lines; the token has no whitespace, so join the pieces.
    const token = plain.replace(/\s+/g, '').match(TOKEN)?.[0];
    if (token) {
      this.#output = '';
      this.#child?.kill('SIGTERM');
      this.#cleanup();
      const saved = await this.opts.save(token);
      this.#state = saved.ok
        ? { ...this.#state, state: 'done', needsCode: false, error: null }
        : { ...this.#state, state: 'failed', needsCode: false, error: saved.error.message };
      return;
    }
    const url = plain.match(URL_RE)?.[0] ?? null;
    const needsCode = /paste (the )?code|enter (the )?code|authorization code/i.test(plain.split('\n').slice(-15).join('\n'));
    this.#state = { ...this.#state, url: this.#state.url ?? url, needsCode: this.#state.needsCode || needsCode };
  }

  #fail(error: string): SignInState {
    this.#output = '';
    this.#state = { ...this.#state, state: 'failed', needsCode: false, error };
    return this.status();
  }

  #cleanup(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#child = null;
  }
}
