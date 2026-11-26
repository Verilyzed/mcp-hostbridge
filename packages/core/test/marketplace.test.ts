import { describe, expect, it } from 'vitest';
import { harness } from './harness';

const palette = (version: string, extra = {}) => ({
  schemaVersion: 1,
  id: 'team-tools',
  name: 'Team tools',
  version,
  commands: [{ id: 'team_hello', description: 'hello', exec: ['echo', 'hi'], approval: 'auto', ...extra }],
});

function market(h: ReturnType<typeof harness>, versions: string[]) {
  h.marketplace.files.set('/Users/dev/market', {
    'index.json': JSON.stringify({
      schemaVersion: 1,
      palettes: versions.map((v) => ({ id: 'team-tools', version: v, path: `palettes/team-tools-${v}.json` })),
    }),
    ...Object.fromEntries(versions.map((v) => [`palettes/team-tools-${v}.json`, JSON.stringify(palette(v))])),
  });
}

describe('marketplace sources', () => {
  it('adds a folder source, browses it and imports through the normal checks', async () => {
    const h = harness();
    market(h, ['1.0.0', '1.1.0']);
    const src = await h.uc.addSource({ name: 'Team', kind: 'folder', location: '/Users/dev/market' });
    if (!src.ok) throw new Error(src.error.message);
    expect(src.value.lastError).toBeNull();

    const listed = await h.uc.browseSource(src.value.id);
    expect(listed.ok && listed.value.map((e) => [e.version, e.inLibrary])).toEqual([
      ['1.0.0', false],
      ['1.1.0', false],
    ]);
    const preview = await h.uc.previewFromSource(src.value.id, 'team-tools', '1.0.0');
    expect(preview.ok && preview.value.warnings).toContain('team_hello: runs without asking');
    const imported = await h.uc.importFromSource(src.value.id, 'team-tools', '1.0.0');
    expect(imported.ok).toBe(true);
    const lib = await h.uc.listPalettes();
    expect(lib.find((p) => p.palette.id === 'team-tools')?.source).toBe('market:Team');
  });

  it('offers newer versions for installed palettes, never applies them', async () => {
    const h = harness();
    market(h, ['1.0.0', '1.2.0']);
    const src = await h.uc.addSource({ name: 'Team', kind: 'folder', location: '/Users/dev/market' });
    await h.uc.importFromSource(src.ok ? src.value.id : '', 'team-tools', '1.0.0');
    const added = await h.uc.addProject({ name: 'shop', hostPath: '/Users/dev/shop' });
    await h.tasks.idle();
    const pid = added.ok ? added.value.id : '';
    await h.uc.installPalette(pid, { id: 'team-tools', version: '1.0.0' });
    const updates = await h.uc.paletteUpdates(pid);
    expect(updates.ok && updates.value).toEqual([
      { paletteId: 'team-tools', installed: '1.0.0', available: '1.2.0', from: 'Team', sourceId: src.ok ? src.value.id : '' },
    ]);
    const view = await h.uc.getProject(pid);
    expect(view.ok && view.value.config.palettes).toEqual([{ id: 'team-tools', version: '1.0.0' }]);
  });

  it('rejects index entries that do not match the file', async () => {
    const h = harness();
    h.marketplace.files.set('/m', {
      'index.json': JSON.stringify({ schemaVersion: 1, palettes: [{ id: 'team-tools', version: '9.0.0', path: 'p.json' }] }),
      'p.json': JSON.stringify(palette('1.0.0')),
    });
    const src = await h.uc.addSource({ name: 'Bad', kind: 'folder', location: '/m' });
    const r = await h.uc.importFromSource(src.ok ? src.value.id : '', 'team-tools', '9.0.0');
    expect(!r.ok && r.error.message).toMatch(/index says team-tools@9.0.0/);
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
