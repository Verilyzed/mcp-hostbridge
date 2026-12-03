/**
 * Output of a background command: capped, oldest text dropped first, offsets
 * absolute (an offset stays valid after older text is dropped).
 */
export class OutputBuffer {
  #text = '';
  /** Absolute offset of the first character still kept. */
  #start = 0;

  constructor(private readonly max = 1024 * 1024) {}

  append(text: string): void {
    this.#text += text;
    const over = this.#text.length - this.max;
    if (over > 0) {
      this.#text = this.#text.slice(over);
      this.#start += over;
    }
  }

  /** Total characters ever written. */
  get total(): number {
    return this.#start + this.#text.length;
  }

  /** From absolute `offset` (moved up to what is still kept), at most `limit` characters. */
  read(offset: number, limit: number): { text: string; offset: number; dropped: boolean } {
    const from = Math.max(offset, this.#start);
    const text = this.#text.slice(from - this.#start, from - this.#start + limit);
    return { text, offset: from, dropped: from > offset };
  }

  /** The newest `n` characters. */
  tail(n: number): string {
    return this.#text.length > n ? this.#text.slice(this.#text.length - n) : this.#text;
  }

  /** Everything still kept. */
  text(): string {
    return this.#text;
  }
}
