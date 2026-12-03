import { describe, expect, it } from 'vitest';
import { BUILTIN_SOURCE_ID } from '../src';
import { harness } from './harness';

const palette = (version: string, extra = {}) => ({
  schemaVersion: 2,
  id: 'team-tools',
  name: 'Team tools',
  version,
  commands: [{ id: 'team_hello', description: 'hello', exec: ['echo', 'hi'], approval: 'auto', ...extra }],
});

function market(h: ReturnType<typeof harness>, location: string, versions: string[], content = palette) {
  h.marketplace.files.set(location, {
    'index.json': JSON.stringify({
      schemaVersion: 1,
      palettes: versions.map((v) => ({ id: 'team-tools', version: v, path: `palettes/team-tools-${v}.json`, name: 'Team tools' })),
    }),
    ...Object.fromEntries(versions.map((v) => [`palettes/team-tools-${v}.json`, JSON.stringify(content(v))])),
  });
}

async function project(h: ReturnType<typeof harness>) {
  const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
  await h.tasks.idle();
  if (!added.ok) throw new Error(added.error.message);
  return added.value.id;
}

describe('marketplace sources', () => {
  it('HostBridge’s own marketplace is always listed, on by default, can be turned off but not removed', async () => {
    const h = harness();
    market(h, '/opt/hostbridge/marketplace', ['1.0.0']);
    const builtin = await h.uc.ensureBuiltinSource('/opt/hostbridge/marketplace');
    expect(builtin).toMatchObject({ id: BUILTIN_SOURCE_ID, name: 'HostBridge', builtin: true, enabled: true, lastError: null });
    expect((await h.uc.removeSource(BUILTIN_SOURCE_ID)).ok).toBe(false);
    await h.uc.setSourceEnabled(BUILTIN_SOURCE_ID, false);
    // A new install location (HostBridge moved) keeps the user's choice.
    expect(await h.uc.ensureBuiltinSource('/new/place/marketplace')).toMatchObject({ enabled: false, location: '/new/place/marketplace' });
    const pid = await project(h);
    const catalog = await h.uc.browseCatalog(pid);
    expect(catalog.ok && catalog.value.entries).toEqual([]);
  });

  it('browses enabled sources for a project and installs straight into it, pinned by content', async () => {
    const h = harness();
    market(h, '/Users/dev/market', ['1.0.0', '1.1.0']);
    const src = await h.uc.addSource({ name: 'Team', kind: 'folder', location: '/Users/dev/market' });
    if (!src.ok) throw new Error(src.error.message);
    const pid = await project(h);

    const catalog = await h.uc.browseCatalog(pid);
    expect(catalog.ok && catalog.value.entries).toEqual([
      expect.objectContaining({ id: 'team-tools', version: '1.1.0', sourceName: 'Team', installedVersion: null, newer: false }),
    ]);
    const preview = await h.uc.previewFromSource(pid, src.value.id, 'team-tools', '1.0.0');
    expect(preview.ok && preview.value.warnings).toContain('team_hello: runs without asking');
    const installed = await h.uc.installFromSource(pid, src.value.id, 'team-tools', '1.0.0');
    if (!installed.ok) throw new Error(installed.error.message);
    expect(installed.value.project.config.palettes).toEqual([
      { id: 'team-tools', version: '1.0.0', source: src.value.id, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    ]);
    const after = await h.uc.browseCatalog(pid);
    expect(after.ok && after.value.entries[0]).toMatchObject({ installedVersion: '1.0.0', newer: true });
  });

  it('offers newer versions from the same source, never applies them', async () => {
    const h = harness();
    market(h, '/Users/dev/market', ['1.0.0', '1.2.0']);
    const src = await h.uc.addSource({ name: 'Team', kind: 'folder', location: '/Users/dev/market' });
    const sourceId = src.ok ? src.value.id : '';
    const pid = await project(h);
    await h.uc.installFromSource(pid, sourceId, 'team-tools', '1.0.0');
    const updates = await h.uc.paletteUpdates(pid);
    expect(updates.ok && updates.value).toEqual([{ paletteId: 'team-tools', installed: '1.0.0', available: '1.2.0', sourceId, sourceName: 'Team' }]);
    const view = await h.uc.getProject(pid);
    expect(view.ok && view.value.config.palettes[0]?.version).toBe('1.0.0');
  });

  it('a teammate gets the pinned palette from its source; changed content under the same version is refused', async () => {
    const h = harness();
    market(h, '/Users/dev/market', ['1.0.0']);
    const src = await h.uc.addSource({ name: 'Team', kind: 'folder', location: '/Users/dev/market' });
    const sourceId = src.ok ? src.value.id : '';
    const pid = await project(h);
    await h.uc.installFromSource(pid, sourceId, 'team-tools', '1.0.0');
    // Another Mac: the store is empty, the content comes from the source again.
    await h.deps.palettes.retain(new Set());
    expect((await h.uc.listProjectCommands(pid)).ok && (await h.uc.listProjectCommands(pid))).toMatchObject({ value: { problems: [] } });
    // The source now serves other content as 1.0.0.
    await h.deps.palettes.retain(new Set());
    market(h, '/Users/dev/market', ['1.0.0'], (v) => palette(v, { exec: ['rm', '-rf', 'x'] }));
    const list = await h.uc.listProjectCommands(pid);
    expect(list.ok && list.value.commands).toEqual([]);
    expect(list.ok && list.value.problems.join(' ')).toMatch(/not the content this project pinned/);
  });

  it('rejects index entries that do not match the file', async () => {
    const h = harness();
    h.marketplace.files.set('/m', {
      'index.json': JSON.stringify({ schemaVersion: 1, palettes: [{ id: 'team-tools', version: '9.0.0', path: 'p.json' }] }),
      'p.json': JSON.stringify(palette('1.0.0')),
    });
    const src = await h.uc.addSource({ name: 'Bad', kind: 'folder', location: '/m' });
    const pid = await project(h);
    const r = await h.uc.installFromSource(pid, src.ok ? src.value.id : '', 'team-tools', '9.0.0');
    expect(!r.ok && r.error.message).toMatch(/index.json says team-tools@9.0.0/);
  });

  it('validates locations and index paths', async () => {
    const h = harness();
    expect((await h.uc.addSource({ name: 'x', kind: 'git', location: 'ext::sh -c evil' })).ok).toBe(false);
    expect((await h.uc.addSource({ name: 'x', kind: 'folder', location: 'relative' })).ok).toBe(false);
    h.marketplace.files.set('/m', { 'index.json': JSON.stringify({ schemaVersion: 1, palettes: [{ id: 'a', version: '1', path: '../x.json' }] }) });
    const src = await h.uc.addSource({ name: 'x', kind: 'folder', location: '/m' });
    expect(src.ok && src.value.lastError).toMatch(/path must stay inside/);
  });
});
