CREATE TABLE `projects` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`slug` text NOT NULL,
	`host_path` text NOT NULL,
	`mode` text NOT NULL,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `projects_slug_unique` ON `projects` (`slug`);--> statement-breakpoint
CREATE UNIQUE INDEX `projects_host_path_unique` ON `projects` (`host_path`);--> statement-breakpoint
CREATE TABLE `sandboxes` (
	`id` text PRIMARY KEY NOT NULL,
	`worktree_id` text NOT NULL,
	`provider_id` text NOT NULL,
	`provider_ref` text NOT NULL,
	`name` text NOT NULL,
	`guest_path` text NOT NULL,
	`isolation` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`worktree_id`) REFERENCES `worktrees`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sandboxes_worktree_id_unique` ON `sandboxes` (`worktree_id`);--> statement-breakpoint
CREATE TABLE `worktrees` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`branch` text,
	`is_default` integer NOT NULL,
	`host_path` text NOT NULL,
	`state` text NOT NULL,
	`completed_steps` text DEFAULT '[]' NOT NULL,
	`last_error` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
