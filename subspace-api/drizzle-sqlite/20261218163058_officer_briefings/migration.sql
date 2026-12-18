CREATE TABLE `channel_assignments` (
	`user_id` text PRIMARY KEY,
	`generation` integer NOT NULL,
	CONSTRAINT `fk_channel_assignments_user_id_users_id_fk` FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON DELETE CASCADE,
	CONSTRAINT "channel_assignments_user_id_uuid" CHECK("user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
CREATE TABLE `channel_requests` (
	`organisation_id` text NOT NULL,
	`fleet_id` text NOT NULL,
	`ship_id` text,
	`channel_key` text NOT NULL,
	`requests` text NOT NULL,
	CONSTRAINT `channel_requests_pk` PRIMARY KEY(`organisation_id`, `fleet_id`, `channel_key`),
	CONSTRAINT `fk_channel_requests_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_channel_requests_organisation_id_fleet_id_fleets_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`fleet_id`) REFERENCES `fleets`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_channel_requests_organisation_id_fleet_id_ship_id_ships_organisation_id_fleet_id_id_fk` FOREIGN KEY (`organisation_id`,`fleet_id`,`ship_id`) REFERENCES `ships`(`organisation_id`,`fleet_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "channel_requests_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "channel_requests_fleet_id_uuid" CHECK("fleet_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "channel_requests_ship_id_uuid" CHECK("ship_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
CREATE TABLE `github_poll_failures` (
	`organisation_id` text NOT NULL,
	`repository` text NOT NULL,
	`failure` text NOT NULL,
	CONSTRAINT `github_poll_failures_pk` PRIMARY KEY(`organisation_id`, `repository`),
	CONSTRAINT `fk_github_poll_failures_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "github_poll_failures_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
CREATE TABLE `github_pull_reviews` (
	`organisation_id` text NOT NULL,
	`repository` text NOT NULL,
	`number` integer NOT NULL,
	`login` text NOT NULL,
	`head_sha` text NOT NULL,
	`verdict` text NOT NULL,
	`observed_at` integer NOT NULL,
	`submitted_at` text NOT NULL,
	`review_id` text NOT NULL,
	CONSTRAINT `github_pull_reviews_pk` PRIMARY KEY(`organisation_id`, `repository`, `number`, `login`, `head_sha`),
	CONSTRAINT `fk_github_pull_reviews_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "github_pull_reviews_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
ALTER TABLE `channel_statuses` ADD `maintenance` text;--> statement-breakpoint
ALTER TABLE `channel_statuses` ADD `write_revision` integer;--> statement-breakpoint
ALTER TABLE `github_pull_requests` ADD `head_sha` text;--> statement-breakpoint
ALTER TABLE `github_pull_requests` ADD `closure_verified_at` integer;
--> statement-breakpoint
CREATE TRIGGER advance_channel_assignment AFTER UPDATE OF active, agent_fleet_id, agent_ship_id, agent_rank ON users
WHEN OLD.active IS NOT NEW.active OR OLD.agent_fleet_id IS NOT NEW.agent_fleet_id
  OR OLD.agent_ship_id IS NOT NEW.agent_ship_id OR OLD.agent_rank IS NOT NEW.agent_rank
BEGIN
  INSERT INTO channel_assignments(user_id, generation) VALUES (NEW.id, 1)
  ON CONFLICT(user_id) DO UPDATE SET generation = channel_assignments.generation + 1;
END;
