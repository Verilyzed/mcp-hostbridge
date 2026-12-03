import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { BackgroundTasks, Clock, ContentHasher, IdGenerator, TempFiles, Timers } from '@hostbridge/core';
import type { FastifyBaseLogger } from 'fastify';

export const systemClock: Clock = { now: () => new Date() };

export const sha256Hasher: ContentHasher = { sha256: (text) => createHash('sha256').update(text, 'utf8').digest('hex') };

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

/** Private scratch files under `<home>/tmp` (0600), e.g. git bundles in transit. */
export class DirTempFiles implements TempFiles {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  async create(label: string) {
    const path = join(this.dir, `${label.replace(/[^a-z0-9-]/gi, '')}-${randomBytes(8).toString('hex')}`);
    await (await open(path, 'wx', 0o600)).close();
    return { path, dispose: () => rm(path, { force: true }) };
  }
}
