CREATE TABLE `initiative_daily_updates` (
	`organisation_id` text NOT NULL,
	`initiative_id` text NOT NULL,
	`report_date` text NOT NULL,
	`author_id` text NOT NULL,
	`body` text NOT NULL,
	`published_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `initiative_daily_updates_pk` PRIMARY KEY(`organisation_id`, `initiative_id`, `report_date`),
	CONSTRAINT `fk_initiative_daily_updates_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_initiative_daily_updates_organisation_id_initiative_id_initiatives_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`initiative_id`) REFERENCES `initiatives`(`organisation_id`,`id`),
	CONSTRAINT `fk_initiative_daily_updates_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT "initiative_daily_updates_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "initiative_daily_updates_initiative_id_uuid" CHECK("initiative_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "initiative_daily_updates_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "initiative_daily_updates_report_date_date" CHECK("report_date" is date("report_date"))
);
--> statement-breakpoint
CREATE TABLE `github_pull_request_activity` (
	`organisation_id` text NOT NULL,
	`pull_request_id` text NOT NULL,
	`changed_at` integer NOT NULL,
	`observed_at` integer NOT NULL,
	`title` text,
	`state` text,
	CONSTRAINT `github_pull_request_activity_pk` PRIMARY KEY(`organisation_id`, `pull_request_id`, `changed_at`, `observed_at`),
	CONSTRAINT `fk_github_pull_request_activity_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_github_pull_request_activity_organisation_id_pull_request_id_github_pull_requests_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`pull_request_id`) REFERENCES `github_pull_requests`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "github_pull_request_activity_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "github_pull_request_activity_pull_request_id_uuid" CHECK("pull_request_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
CREATE INDEX `github_pull_request_activity_organisation_id_observed_at_index` ON `github_pull_request_activity` (`organisation_id`,`observed_at`);
--> statement-breakpoint
-- Preserve actual observations only; existing pull requests are deliberately not backfilled.
-- These are the SQLite equivalents of record_github_pull_request_activity on PostgreSQL.
CREATE TRIGGER record_github_pull_request_activity_insert
AFTER INSERT ON github_pull_requests
BEGIN
  INSERT INTO github_pull_request_activity
    (organisation_id, pull_request_id, changed_at, observed_at, title, state)
  VALUES
    (NEW.organisation_id, NEW.id, NEW.github_updated_at, NEW.last_observed_at, NEW.title, NEW.state)
  ON CONFLICT DO NOTHING;
END;
--> statement-breakpoint
CREATE TRIGGER record_github_pull_request_activity_update
AFTER UPDATE OF github_updated_at, title, state ON github_pull_requests
WHEN NEW.github_updated_at IS NOT OLD.github_updated_at
  OR NEW.title IS NOT OLD.title
  OR NEW.state IS NOT OLD.state
BEGIN
  INSERT INTO github_pull_request_activity
    (organisation_id, pull_request_id, changed_at, observed_at, title, state)
  VALUES
    (NEW.organisation_id, NEW.id, NEW.github_updated_at, NEW.last_observed_at, NEW.title, NEW.state)
  ON CONFLICT DO NOTHING;
END;
