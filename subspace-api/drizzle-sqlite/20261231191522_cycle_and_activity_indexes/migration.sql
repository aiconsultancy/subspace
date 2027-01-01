DROP INDEX IF EXISTS `issue_activity_organisation_id_issue_id_created_at_index`;--> statement-breakpoint
CREATE INDEX `issues_organisation_cycle_idx` ON `issues` (`organisation_id`,`cycle_id`);
