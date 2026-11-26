import { randomBytes } from 'node:crypto';
import type { BackgroundTasks, Clock, IdGenerator, Timers } from '@hostbridge/core';
import type { FastifyBaseLogger } from 'fastify';

export const systemClock: Clock = { now: () => new Date() };

export const realTimers: Timers = {
  after(ms, fn) {
    const t = setTimeout(fn, ms);
    t.unref();
    return () => clearTimeout(t);
  },
};

export const randomIds: IdGenerator = {
  next: (prefix) => `${prefix}_${randomBytes(10).toString('hex')}`,
};

/** Runs tasks detached from the request, logs failures, and can be drained on shutdown. */
export class LoggedTasks implements BackgroundTasks {
  readonly #running = new Set<Promise<void>>();
  constructor(private readonly log: Pick<FastifyBaseLogger, 'error' | 'info'>) {}

  run(name: string, task: () => Promise<void>): void {
    const p = task()
      .catch((error) => this.log.error({ err: error, task: name }, 'background task failed'))
      .finally(() => this.#running.delete(p));
    this.#running.add(p);
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.#running]);
  }
}
