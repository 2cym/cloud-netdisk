CREATE TABLE `webdav_locks` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`file_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`file_id`) REFERENCES `files`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_webdav_locks_file` ON `webdav_locks` (`file_id`);--> statement-breakpoint
CREATE INDEX `idx_webdav_locks_expiry` ON `webdav_locks` (`expires_at`);--> statement-breakpoint
ALTER TABLE `files` ADD `is_locked` integer DEFAULT false NOT NULL;