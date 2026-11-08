ALTER TABLE `files` ADD `hash` text;--> statement-breakpoint
CREATE INDEX `idx_files_hash` ON `files` (`hash`);