CREATE TABLE `command_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`worktree_id` text NOT NULL,
	`proposed` text NOT NULL,
	`approved` text,
	`reason` text NOT NULL,
	`args` text NOT NULL,
	`preview` text NOT NULL,
	`risks` text NOT NULL,
	`status` text NOT NULL,
	`decision_note` text,
	`run_id` text,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL,
	`decided_at` text
);
--> statement-breakpoint
CREATE INDEX `command_requests_status` ON `command_requests` (`status`);--> statement-breakpoint
CREATE INDEX `command_requests_project` ON `command_requests` (`project_id`,`created_at`);--> statement-breakpoint
CREATE INDEX `command_requests_worktree` ON `command_requests` (`worktree_id`,`created_at`);--> statement-breakpoint
ALTER TABLE `projects` ADD `shared_claude_login` integer DEFAULT true NOT NULL;