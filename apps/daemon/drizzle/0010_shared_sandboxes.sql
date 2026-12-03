-- A sandbox belongs to a project; worktrees point at it (phase 9, shared sandboxes).
-- Every existing sandbox row had exactly one worktree: it keeps that worktree's project and mode,
-- the worktree takes over the sandbox's guest path and git state. Nothing is lost.
CREATE TABLE `__hb_sandbox_map` AS SELECT `worktree_id`, `id` AS `sandbox_id`, `guest_path`, `git` FROM `sandboxes`;--> statement-breakpoint
CREATE TABLE `__new_sandboxes` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`mode` text NOT NULL,
	`keep` integer DEFAULT false NOT NULL,
	`provider_id` text NOT NULL,
	`provider_ref` text NOT NULL,
	`name` text NOT NULL,
	`guest_user` text,
	`isolation` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`project_id`) REFERENCES `projects`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO `__new_sandboxes`(`id`, `project_id`, `mode`, `keep`, `provider_id`, `provider_ref`, `name`, `guest_user`, `isolation`, `created_at`)
SELECT s.`id`, w.`project_id`, w.`mode`, 0, s.`provider_id`, s.`provider_ref`, s.`name`, s.`guest_user`, s.`isolation`, s.`created_at`
FROM `sandboxes` s JOIN `worktrees` w ON w.`id` = s.`worktree_id`;--> statement-breakpoint
DROP TABLE `sandboxes`;--> statement-breakpoint
ALTER TABLE `__new_sandboxes` RENAME TO `sandboxes`;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `sandbox_id` text REFERENCES `sandboxes`(`id`) ON UPDATE no action ON DELETE set null;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `guest_path` text DEFAULT '/workspace' NOT NULL;--> statement-breakpoint
ALTER TABLE `worktrees` ADD `git` text;--> statement-breakpoint
UPDATE `worktrees` SET
	`sandbox_id` = (SELECT m.`sandbox_id` FROM `__hb_sandbox_map` m WHERE m.`worktree_id` = `worktrees`.`id`),
	`guest_path` = COALESCE((SELECT m.`guest_path` FROM `__hb_sandbox_map` m WHERE m.`worktree_id` = `worktrees`.`id`), '/workspace'),
	`git` = (SELECT m.`git` FROM `__hb_sandbox_map` m WHERE m.`worktree_id` = `worktrees`.`id`);--> statement-breakpoint
DROP TABLE `__hb_sandbox_map`;
