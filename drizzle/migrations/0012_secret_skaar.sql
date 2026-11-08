ALTER TABLE `users` ADD `api_token` text;--> statement-breakpoint
CREATE UNIQUE INDEX `users_api_token_unique` ON `users` (`api_token`);