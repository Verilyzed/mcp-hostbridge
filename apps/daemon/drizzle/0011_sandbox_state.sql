ALTER TABLE `sandboxes` ADD `state` text DEFAULT 'ready' NOT NULL;--> statement-breakpoint
ALTER TABLE `sandboxes` ADD `last_error` text;--> statement-breakpoint
ALTER TABLE `sandboxes` ADD `customized` integer DEFAULT false NOT NULL;