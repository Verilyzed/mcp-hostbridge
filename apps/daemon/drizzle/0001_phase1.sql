CREATE TABLE `approvals` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`project_id` text NOT NULL,
	`worktree_id` text NOT NULL,
	`command_id` text NOT NULL,
	`description` text NOT NULL,
	`argv` text NOT NULL,
	`cwd` text NOT NULL,
	`status` text NOT NULL,
	`reason` text,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`decided_at` text
);
--> statement-breakpoint
CREATE INDEX `approvals_status` ON `approvals` (`status`);--> statement-breakpoint
CREATE TABLE `command_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`worktree_id` text NOT NULL,
	`command_id` text NOT NULL,
	`palette_id` text NOT NULL,
	`palette_version` text NOT NULL,
	`args` text NOT NULL,
	`argv` text NOT NULL,
	`cwd` text NOT NULL,
	`decision` text NOT NULL,
	`status` text NOT NULL,
	`exit_code` integer,
	`stdout` text NOT NULL,
	`stderr` text NOT NULL,
	`truncated` integer NOT NULL,
	`error` text,
	`started_at` text NOT NULL,
	`finished_at` text,
	`duration_ms` integer
);
--> statement-breakpoint
CREATE INDEX `command_runs_project` ON `command_runs` (`project_id`,`started_at`);--> statement-breakpoint
CREATE INDEX `command_runs_status` ON `command_runs` (`status`);--> statement-breakpoint
CREATE TABLE `palettes` (
	`id` text NOT NULL,
	`version` text NOT NULL,
	`palette` text NOT NULL,
	`source` text NOT NULL,
	`imported_at` text NOT NULL,
	PRIMARY KEY(`id`, `version`)
);
--> statement-breakpoint
ALTER TABLE `projects` ADD `stack` text DEFAULT '{"stacks":[],"suggestedPalettes":[],"aptPackages":[]}' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `config` text DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE `projects` ADD `config_hash` text;--> statement-breakpoint
ALTER TABLE `sandboxes` ADD `guest_user` text;