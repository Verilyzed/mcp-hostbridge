import { sql } from 'drizzle-orm';
import { type AnySQLiteColumn, index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const projects = sqliteTable('projects', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  hostPath: text('host_path').notNull().unique(),
  /** Default mode for new worktrees (column name from phase 0). */
  defaultMode: text('mode', { enum: ['mounted', 'isolated'] }).notNull(),
  stack: text('stack', { mode: 'json' })
    .notNull()
    .default(sql`'{"stacks":[],"suggestedPalettes":[],"aptPackages":[]}'`),
  /** The accepted .hostbridge/project.json. */
  config: text('config', { mode: 'json' }).notNull().default(sql`'{}'`),
  configHash: text('config_hash'),
  /** Sandboxes get the host's Claude login (phase 3); false = log in per VM. */
  sharedClaudeLogin: integer('shared_claude_login', { mode: 'boolean' }).notNull().default(true),
  /** How the host authenticates git and GitHub for this project (GitAuth JSON). */
  gitAuth: text('git_auth', { mode: 'json' }).notNull().default(sql`'{"kind":"default"}'`),
  /** Host features on/off and tool approvals (phase 7). */
  features: text('features', { mode: 'json' }).notNull().default(sql`'{}'`),
  createdAt: text('created_at').notNull(),
});

export const worktrees = sqliteTable('worktrees', {
  id: text('id').primaryKey(),
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  branch: text('branch'),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull(),
  mode: text('mode', { enum: ['mounted', 'isolated'] }).notNull().default('mounted'),
  /** '' for isolated worktrees (no host folder); kept NOT NULL to avoid rebuilding the table. */
  hostPath: text('host_path').notNull(),
  gitCommonDir: text('git_common_dir'),
  baseBranch: text('base_branch', { mode: 'json' }).$type<{ remote: string | null; branch: string } | null>(),
  /** The sandbox the worktree lives in; set once provisioning has created or chosen one. */
  sandboxId: text('sandbox_id').references((): AnySQLiteColumn => sandboxes.id, { onDelete: 'set null' }),
  /** Where the worktree is inside its sandbox. */
  guestPath: text('guest_path').notNull().default('/workspace'),
  /** Last known state of the worktree's branch (host git when mounted, reported by the sandbox when isolated). */
  git: text('git', { mode: 'json' }),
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
  projectId: text('project_id')
    .notNull()
    .references(() => projects.id, { onDelete: 'cascade' }),
  mode: text('mode', { enum: ['mounted', 'isolated'] }).notNull(),
  /** Survives its last worktree. */
  keep: integer('keep', { mode: 'boolean' }).notNull().default(false),
  providerId: text('provider_id').notNull(),
  providerRef: text('provider_ref').notNull(),
  name: text('name').notNull(),
  guestUser: text('guest_user'),
  isolation: text('isolation', { mode: 'json' }),
  state: text('state', { enum: ['creating', 'ready', 'failed'] }).notNull().default('ready'),
  lastError: text('last_error'),
  customized: integer('customized', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull(),
});

/** Content of installed palettes by SHA-256 (projects pin id@version + hash). Not a library. */
export const paletteStore = sqliteTable('palette_store', {
  sha256: text('sha256').primaryKey(),
  palette: text('palette', { mode: 'json' }).notNull(),
});

/** Audit log. No foreign key: runs stay when their project is removed. */
export const commandRuns = sqliteTable(
  'command_runs',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    worktreeId: text('worktree_id').notNull(),
    branch: text('branch'),
    commandId: text('command_id').notNull(),
    paletteId: text('palette_id').notNull(),
    paletteVersion: text('palette_version').notNull(),
    args: text('args', { mode: 'json' }).notNull(),
    argv: text('argv', { mode: 'json' }).notNull(),
    cwd: text('cwd').notNull(),
    decision: text('decision').notNull(),
    status: text('status').notNull(),
    exitCode: integer('exit_code'),
    stdout: text('stdout').notNull(),
    stderr: text('stderr').notNull(),
    truncated: integer('truncated', { mode: 'boolean' }).notNull(),
    error: text('error'),
    startedAt: text('started_at').notNull(),
    finishedAt: text('finished_at'),
    durationMs: integer('duration_ms'),
  },
  (t) => [index('command_runs_project').on(t.projectId, t.startedAt), index('command_runs_status').on(t.status)],
);

export const approvals = sqliteTable(
  'approvals',
  {
    id: text('id').primaryKey(),
    runId: text('run_id').notNull(),
    projectId: text('project_id').notNull(),
    worktreeId: text('worktree_id').notNull(),
    commandId: text('command_id').notNull(),
    description: text('description').notNull(),
    argv: text('argv', { mode: 'json' }).notNull(),
    cwd: text('cwd').notNull(),
    status: text('status').notNull(),
    reason: text('reason'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    decidedAt: text('decided_at'),
  },
  (t) => [index('approvals_status').on(t.status)],
);

/** Commands the agent asked for (request_command). No foreign key: kept as audit. */
export const commandRequests = sqliteTable(
  'command_requests',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').notNull(),
    worktreeId: text('worktree_id').notNull(),
    proposed: text('proposed', { mode: 'json' }).notNull(),
    approved: text('approved', { mode: 'json' }),
    reason: text('reason').notNull(),
    args: text('args', { mode: 'json' }).notNull(),
    preview: text('preview', { mode: 'json' }).notNull(),
    risks: text('risks', { mode: 'json' }).notNull(),
    status: text('status').notNull(),
    decisionNote: text('decision_note'),
    runId: text('run_id'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    decidedAt: text('decided_at'),
  },
  (t) => [
    index('command_requests_status').on(t.status),
    index('command_requests_project').on(t.projectId, t.createdAt),
    index('command_requests_worktree').on(t.worktreeId, t.createdAt),
  ],
);

export const marketplaceSources = sqliteTable('marketplace_sources', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  kind: text('kind', { enum: ['folder', 'git'] }).notNull(),
  location: text('location').notNull(),
  builtin: integer('builtin', { mode: 'boolean' }).notNull().default(false),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  lastRefreshedAt: text('last_refreshed_at'),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull(),
});

/** Small app-wide settings that are not secrets (secrets go to the Keychain). */
export const appSettings = sqliteTable('app_settings', {
  key: text('key').primaryKey(),
  value: text('value', { mode: 'json' }).notNull(),
});
