import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = join(__dirname, '../drizzle');
const statements = (file: string) =>
  readFileSync(join(dir, file), 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter(Boolean);

/** Applies the migrations before `0010_shared_sandboxes`, adds a 1:1 project, then applies it. */
describe('0010_shared_sandboxes', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const before = files.filter((f) => f < '0010');
  const migrate = files.find((f) => f.startsWith('0010_shared_sandboxes')) as string;

  function legacyDb() {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    for (const f of before) for (const s of statements(f)) db.exec(s);
    db.exec(`
      INSERT INTO projects (id, name, slug, host_path, mode, created_at) VALUES ('prj_1','shop','shop','/Users/dev/shop','mounted','2026-01-01');
      INSERT INTO worktrees (id, project_id, branch, is_default, mode, host_path, state, updated_at) VALUES
        ('wt_main','prj_1',NULL,1,'mounted','/Users/dev/shop','ready','2026-01-01'),
        ('wt_iso','prj_1','feature/x',0,'isolated','','ready','2026-01-01'),
        ('wt_none','prj_1','feature/y',0,'mounted','/Users/dev/shop.worktrees/feature-y','creating','2026-01-01');
      INSERT INTO sandboxes (id, worktree_id, provider_id, provider_ref, name, guest_path, guest_user, isolation, git, created_at) VALUES
        ('sbx_main','wt_main','orbstack','m1','hb-shop','/workspace','dev','{"ok":true}',NULL,'2026-01-01'),
        ('sbx_iso','wt_iso','orbstack','m2','hb-shop-feature-x','/workspace','dev',NULL,'{"head":"abc"}','2026-01-02');
    `);
    return db;
  }

  it('turns every 1:1 row into a project sandbox the worktree points at', () => {
    const db = legacyDb();
    for (const s of statements(migrate)) db.exec(s);
    const sandboxes = db.prepare('SELECT id, project_id, mode, keep, name, guest_user, isolation FROM sandboxes ORDER BY id').all();
    expect(sandboxes).toEqual([
      { id: 'sbx_iso', project_id: 'prj_1', mode: 'isolated', keep: 0, name: 'hb-shop-feature-x', guest_user: 'dev', isolation: null },
      { id: 'sbx_main', project_id: 'prj_1', mode: 'mounted', keep: 0, name: 'hb-shop', guest_user: 'dev', isolation: '{"ok":true}' },
    ]);
    const worktrees = db.prepare('SELECT id, sandbox_id, guest_path, git FROM worktrees ORDER BY id').all();
    expect(worktrees).toEqual([
      { id: 'wt_iso', sandbox_id: 'sbx_iso', guest_path: '/workspace', git: '{"head":"abc"}' },
      { id: 'wt_main', sandbox_id: 'sbx_main', guest_path: '/workspace', git: null },
      { id: 'wt_none', sandbox_id: null, guest_path: '/workspace', git: null },
    ]);
  });

  it('leaves no helper table behind, and a sandbox can now hold several worktrees', () => {
    const db = legacyDb();
    for (const s of statements(migrate)) db.exec(s);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE '%hb_sandbox_map%' OR name LIKE '__new%'").all()).toEqual([]);
    db.exec("UPDATE worktrees SET sandbox_id = 'sbx_main' WHERE id = 'wt_iso'");
    expect(db.prepare("SELECT count(*) AS n FROM worktrees WHERE sandbox_id = 'sbx_main'").get()).toEqual({ n: 2 });
  });

  it('removing a sandbox keeps its worktrees, removing a project removes its sandboxes', () => {
    const db = legacyDb();
    for (const s of statements(migrate)) db.exec(s);
    db.exec("DELETE FROM sandboxes WHERE id = 'sbx_iso'");
    expect(db.prepare("SELECT sandbox_id FROM worktrees WHERE id = 'wt_iso'").get()).toEqual({ sandbox_id: null });
    db.exec("DELETE FROM projects WHERE id = 'prj_1'");
    expect(db.prepare('SELECT count(*) AS n FROM sandboxes').get()).toEqual({ n: 0 });
  });
});

/** 0011 gives sandboxes a state; every sandbox that exists already is a working one. */
describe('0011_sandbox_state', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  const upTo = (n: string) => files.filter((f) => f < n);
  const migrate = files.find((f) => f.startsWith('0011_sandbox_state')) as string;

  it('marks existing sandboxes ready, not customized, without an error', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    for (const f of upTo('0011')) for (const s of statements(f)) db.exec(s);
    db.exec(`
      INSERT INTO projects (id, name, slug, host_path, mode, created_at) VALUES ('prj_1','shop','shop','/Users/dev/shop','mounted','2026-01-01');
      INSERT INTO sandboxes (id, project_id, mode, provider_id, provider_ref, name, created_at) VALUES ('sbx_1','prj_1','isolated','orbstack','m1','hb-shop','2026-01-01');
    `);
    for (const s of statements(migrate)) db.exec(s);
    expect(db.prepare('SELECT state, last_error, customized FROM sandboxes').all()).toEqual([{ state: 'ready', last_error: null, customized: 0 }]);
  });
});
