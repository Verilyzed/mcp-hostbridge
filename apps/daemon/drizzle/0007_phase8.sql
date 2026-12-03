CREATE TABLE `palette_store` (
	`sha256` text PRIMARY KEY NOT NULL,
	`palette` text NOT NULL
);
--> statement-breakpoint
DROP TABLE `palettes`;--> statement-breakpoint
ALTER TABLE `marketplace_sources` ADD `builtin` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `marketplace_sources` ADD `enabled` integer DEFAULT true NOT NULL;