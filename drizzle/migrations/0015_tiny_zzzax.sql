CREATE TABLE `download_quota_usage` (
	`user_id` text NOT NULL,
	`day` text NOT NULL,
	`bytes` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`user_id`, `day`),
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `idx_download_quota_usage_day` ON `download_quota_usage` (`day`);--> statement-breakpoint
ALTER TABLE `users` ADD `download_quota_bytes` integer;