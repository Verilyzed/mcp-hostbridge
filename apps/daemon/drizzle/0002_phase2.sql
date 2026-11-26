CREATE TABLE `marketplace_sources` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`kind` text NOT NULL,
	`location` text NOT NULL,
	`last_refreshed_at` text,
	`last_error` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
ALTER TABLE `command_runs` ADD `branch` text;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `git_common_dir` text;