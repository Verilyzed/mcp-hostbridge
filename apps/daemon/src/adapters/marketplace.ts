import { lstat, open, realpath, rm, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import type { MarketplaceReader, MarketplaceSource, ProcessRunner } from '@hostbridge/core';

const MAX_FILE = 1024 * 1024;
const GIT = ['-c', 'core.hooksPath=/dev/null', '-c', 'protocol.ext.allow=never', '-c', 'protocol.file.allow=never'];

/** Folder sources are read in place; git sources are shallow clones under ~/.hostbridge/marketplaces. */
export class FsMarketplaceReader implements MarketplaceReader {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly dir: string,
    private readonly env: Record<string, string>,
  ) {}

  #root(source: MarketplaceSource) {
    return source.kind === 'folder' ? source.location : join(this.dir, source.id);
  }

  async #git(args: string[]) {
    const r = await this.runner.run(['git', ...GIT, ...args], {
      env: { ...this.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      timeoutMs: 180_000,
    });
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ')}`);
  }

  async refresh(source: MarketplaceSource) {
    const root = this.#root(source);
    if (source.kind === 'folder') {
      if (!(await stat(root).catch(() => null))?.isDirectory()) throw new Error(`${root} is not a folder`);
      return;
    }
    if (await lstat(join(root, '.git')).catch(() => null)) {
      await this.#git(['-C', root, 'fetch', '--depth', '1', '--no-tags', 'origin']);
      await this.#git(['-C', root, 'reset', '--hard', '--quiet', 'FETCH_HEAD']);
    } else {
      await rm(root, { recursive: true, force: true });
      await this.#git(['clone', '--depth', '1', '--no-tags', '--quiet', '--', source.location, root]);
    }
  }

  async readFile(source: MarketplaceSource, path: string) {
    const root = await realpath(this.#root(source));
    const real = await realpath(resolve(root, path));
    if (!(real === root || real.startsWith(root + sep))) throw new Error(`${path} leaves the source folder`);
    const info = await stat(real);
    if (!info.isFile() || info.size > MAX_FILE) throw new Error(`${path} is not a file under 1 MB`);
    const handle = await open(real, 'r');
    try {
      return await handle.readFile({ encoding: 'utf8' });
    } finally {
      await handle.close();
    }
  }

  async forget(source: MarketplaceSource) {
    if (source.kind === 'git') await rm(join(this.dir, source.id), { recursive: true, force: true });
  }
}
