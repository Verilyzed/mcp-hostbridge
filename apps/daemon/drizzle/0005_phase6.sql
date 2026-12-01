ALTER TABLE `sandboxes` ADD `git` text;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `mode` text DEFAULT 'mounted' NOT NULL;