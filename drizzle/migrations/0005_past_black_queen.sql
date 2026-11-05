CREATE TABLE `storage_nodes` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`endpoint` text NOT NULL,
	`region` text DEFAULT 'us-west-004' NOT NULL,
	`access_key` text NOT NULL,
	`secret_key` text NOT NULL,
	`bucket_name` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_storage_nodes_active` ON `storage_nodes` (`is_active`);--> statement-breakpoint
ALTER TABLE `files` ADD `node_id` text;--> statement-breakpoint
ALTER TABLE `upload_sessions` ADD `node_id` text;