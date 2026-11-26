import { sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  hostPath: text('host_path').notNull().unique(),
  mode: text('mode', { enum: ['mounted', 'isolated'] }).notNull(),
  createdAt: text('created_at').notNull(),
});

export const worktrees = sqliteTable('worktrees', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  branch: text('branch'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull(),
  hostPath: text('host_path').notNull(),
  state: text('state', { enum: ['creating', 'ready', 'failed', 'deleting'] }).notNull(),
  completedSteps: text('completed_steps', { mode: 'json' })
    .$type<string[]>()
    .notNull()
    .default(sql`'[]'`),
  lastError: text('last_error'),
  updatedAt: text('updated_at').notNull(),
});

export const sandboxes = sqliteTable('sandboxes', {
  id: text('id').primaryKey(),
  worktreeId: text('worktree_id')
    .notNull()
    .unique()
    .references(() => worktrees.id, { onDelete: 'cascade' }),
  providerId: text('provider_id').notNull(),
  providerRef: text('provider_ref').notNull(),
  name: text('name').notNull(),
  guestPath: text('guest_path').notNull(),
  isolation: text('isolation', { mode: 'json' }),
  createdAt: text('created_at').notNull(),
});
