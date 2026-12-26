CREATE TABLE `b2_alert_events` (
	`id` text PRIMARY KEY NOT NULL,
	`day` text NOT NULL,
	`kind` text NOT NULL,
	`level` text NOT NULL,
	`reason` text NOT NULL,
	`message` text NOT NULL,
	`snapshot` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_b2_alert_events_day` ON `b2_alert_events` (`day`);--> statement-breakpoint
CREATE INDEX `idx_b2_alert_events_created` ON `b2_alert_events` (`created_at`);--> statement-breakpoint
CREATE TABLE `b2_alert_state` (
	`key` text PRIMARY KEY NOT NULL,
	`level` text NOT NULL,
	`last_notified_at` integer NOT NULL,
	`notify_count` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `b2_official_counters` (
	`day` text PRIMARY KEY NOT NULL,
	`class_b` integer NOT NULL,
	`bytes_downloaded` integer,
	`source` text,
	`recorded_by` text,
	`recorded_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `b2_usage_hourly` (
	`day` text NOT NULL,
	`hour` integer NOT NULL,
	`proxied_downloads` integer DEFAULT 0 NOT NULL,
	`direct_redirects` integer DEFAULT 0 NOT NULL,
	`uploads` integer DEFAULT 0 NOT NULL,
	`deletes` integer DEFAULT 0 NOT NULL,
	`copies` integer DEFAULT 0 NOT NULL,
	`multipart_ops` integer DEFAULT 0 NOT NULL,
	`bytes_proxied` integer DEFAULT 0 NOT NULL,
	`bytes_direct_estimated` integer DEFAULT 0 NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`day`, `hour`)
);
--> statement-breakpoint
CREATE INDEX `idx_b2_usage_hourly_day` ON `b2_usage_hourly` (`day`);