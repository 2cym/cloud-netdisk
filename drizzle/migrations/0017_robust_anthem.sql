CREATE TABLE `share_create_usage` (
	`user_id` text NOT NULL,
	`day` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `day`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_share_create_usage_day` ON `share_create_usage` (`day`);--> statement-breakpoint
ALTER TABLE `users` ADD `share_create_limit` integer;