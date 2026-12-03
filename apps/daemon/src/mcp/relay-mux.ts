import type { LineProcess } from '@hostbridge/core';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { type JSONRPCMessage, JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';

/** One frame on the relay's stdio; see packages/guest/guest.js. */
type Frame =
  | { t: 'hello'; v: number; pid: number; socket: string }
  | { c: number; t: 'open'; cwd?: string }
  | { c: number; t: 'msg'; m: string }
  | { c: number; t: 'close' };

/** An MCP transport for one connection multiplexed over the relay. */
export class RelayConnectionTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  #closed = false;

  constructor(
    private readonly relay: LineProcess,
    readonly conn: number,
  ) {}

  async start(): Promise<void> {}

  async send(message: JSONRPCMessage): Promise<void> {
    if (this.#closed) return;
    this.relay.writeLine(JSON.stringify({ c: this.conn, t: 'msg', m: JSON.stringify(message) }));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.relay.writeLine(JSON.stringify({ c: this.conn, t: 'close' }));
    this.onclose?.();
  }

  /** Called by the mux. */
  receive(raw: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      this.onerror?.(new Error('Malformed JSON from the sandbox'));
      return;
    }
    const message = JSONRPCMessageSchema.safeParse(parsed);
    if (!message.success) {
      this.onerror?.(new Error('Invalid JSON-RPC message from the sandbox'));
      return;
    }
    this.onmessage?.(message.data);
  }

  remoteClosed(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.onclose?.();
  }
}

/** Demultiplexes relay frames into per-connection transports. */
export class RelayMux {
  readonly #conns = new Map<number, RelayConnectionTransport>();
  #hello = false;

  constructor(
    private readonly relay: LineProcess,
    private readonly onConnection: (transport: RelayConnectionTransport, cwd: string | null) => void,
    private readonly onHello: (info: { pid: number }) => void = () => {},
  ) {
    relay.onLine((line) => this.#frame(line));
    relay.onExit(() => {
      for (const t of this.#conns.values()) t.remoteClosed();
      this.#conns.clear();
    });
  }

  get connections(): number {
    return this.#conns.size;
  }

  get ready(): boolean {
    return this.#hello;
  }

  #frame(line: string) {
    let frame: Frame;
    try {
      frame = JSON.parse(line) as Frame;
    } catch {
      return; // the relay prints nothing else on stdout; ignore noise
    }
    if (frame.t === 'hello') {
      this.#hello = true;
      this.onHello({ pid: frame.pid });
      return;
    }
    if (typeof (frame as { c?: unknown }).c !== 'number') return;
    if (frame.t === 'open') {
      if (this.#conns.size >= 32) {
        this.relay.writeLine(JSON.stringify({ c: frame.c, t: 'close' }));
        return;
      }
      const transport = new RelayConnectionTransport(this.relay, frame.c);
      this.#conns.set(frame.c, transport);
      // The cwd is the client's own claim; the supervisor decides what it is worth.
      this.onConnection(transport, typeof frame.cwd === 'string' && frame.cwd.length <= 4096 ? frame.cwd : null);
    } else if (frame.t === 'msg' && typeof frame.m === 'string') {
      this.#conns.get(frame.c)?.receive(frame.m);
    } else if (frame.t === 'close') {
      this.#conns.get(frame.c)?.remoteClosed();
      this.#conns.delete(frame.c);
    }
  }
}
