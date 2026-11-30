import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkVersion, EXTENSION_API_VERSION, HostBridgeClient, readDiscovery } from '../src/client';

const discovery = { port: 7420, token: 't0ken', apiVersion: 1, pid: 1 };

function fakeFetch(routes: Record<string, { status?: number; body?: unknown; version?: number }>) {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const impl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const path = new URL(url).pathname + new URL(url).search;
    const route = routes[path] ?? { status: 404, body: { title: 'NotFound', detail: 'no' } };
    return new Response(route.body === undefined ? null : JSON.stringify(route.body), {
      status: route.status ?? 200,
      headers: { 'x-hostbridge-api-version': String(route.version ?? 1) },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe('readDiscovery', () => {
  it('reads daemon.json and returns null when missing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hb-ext-'));
    expect(await readDiscovery(dir)).toBeNull();
    writeFileSync(join(dir, 'daemon.json'), JSON.stringify(discovery));
    expect(await readDiscovery(dir)).toEqual(discovery);
    rmSync(dir, { recursive: true });
  });
});

describe('HostBridgeClient', () => {
  it('authenticates with the token and looks up folders', async () => {
    const lookup = { projectId: 'p', claudeArgv: ['orb', '-m', 'hb-shop', '-w', '/workspace', 'claude'] };
    const { impl, calls } = fakeFetch({ '/api/lookup?path=%2FUsers%2Fdev%2Fshop': { body: lookup } });
    const client = new HostBridgeClient(discovery, impl);
    expect(await client.lookup('/Users/dev/shop')).toEqual(lookup);
    expect((calls[0]?.init?.headers as Record<string, string>).authorization).toBe('Bearer t0ken');
    expect(await client.lookup('/elsewhere')).toBeNull();
  });

  it('lists projects for Switch Worktree', async () => {
    const projects = [{ id: 'p', name: 'shop', worktrees: [] }];
    const { impl, calls } = fakeFetch({ '/api/projects': { body: projects } });
    expect(await new HostBridgeClient(discovery, impl).projects()).toEqual(projects);
    expect(calls[0]?.init?.method).toBe('GET');
  });

  it('surfaces problem details as errors', async () => {
    const { impl } = fakeFetch({ '/api/approvals/a1': { status: 404, body: { title: 'ApprovalNotFound', detail: 'No pending approval a1' } } });
    await expect(new HostBridgeClient(discovery, impl).decide('a1', true)).rejects.toThrow('No pending approval a1');
  });

  it('parses server-sent events', async () => {
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(': connected\n\nevent: ApprovalRequested\ndata: {}\n\nevent: Command'));
        c.enqueue(new TextEncoder().encode('RunFinished\ndata: {}\n\n'));
        c.close();
      },
    });
    const impl = (async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;
    const seen: string[] = [];
    await new HostBridgeClient(discovery, impl).events((t) => seen.push(t), new AbortController().signal);
    expect(seen).toEqual(['ApprovalRequested', 'CommandRunFinished']);
  });
});

describe('checkVersion', () => {
  it('tells the user which side to update', () => {
    expect(checkVersion(EXTENSION_API_VERSION)).toEqual({ ok: true });
    expect(checkVersion(EXTENSION_API_VERSION + 1)).toMatchObject({ message: expect.stringMatching(/update the HostBridge extension/) });
    expect(checkVersion(0)).toMatchObject({ message: expect.stringMatching(/update HostBridge/) });
  });
});
