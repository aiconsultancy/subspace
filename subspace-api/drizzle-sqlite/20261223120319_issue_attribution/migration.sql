CREATE TABLE `issue_worked_by` (
	`organisation_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`user_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	`reason` text NOT NULL,
	CONSTRAINT `issue_worked_by_pk` PRIMARY KEY(`organisation_id`, `issue_id`, `user_id`),
	CONSTRAINT `fk_issue_worked_by_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_worked_by_organisation_id_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`) REFERENCES `issues`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_worked_by_organisation_id_user_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`user_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT "issue_worked_by_reason" CHECK("reason" in ('assigned','backfilled')),
	CONSTRAINT "issue_worked_by_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_worked_by_issue_id_uuid" CHECK("issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_worked_by_user_id_uuid" CHECK("user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
ALTER TABLE `issue_comments` ADD `provenance` text
  CONSTRAINT "issue_comments_provenance_json" CHECK(json_valid("provenance") and json_type("provenance") = 'object');--> statement-breakpoint
ALTER TABLE `issue_comments` ADD `original_created_at` integer;--> statement-breakpoint
ALTER TABLE `issues` ADD `provenance` text
  CONSTRAINT "issues_provenance_json" CHECK(json_valid("provenance") and json_type("provenance") = 'object');--> statement-breakpoint
-- Older change events identify the departing assignee, not the date they took
-- the issue. Record the first available observation and mark it as a backfill.
INSERT INTO issue_worked_by (organisation_id, issue_id, user_id, created_at, reason)
SELECT observed.organisation_id, observed.issue_id, u.id, min(observed.at_time), 'backfilled'
FROM (
  SELECT organisation_id, issue_id, lower(data->>'previousAssigneeId') AS user_id, created_at AS at_time
  FROM issue_activity WHERE kind = 'issue.changed' AND data->>'previousAssigneeId' IS NOT NULL
  UNION ALL
  SELECT organisation_id, id, cast(assignee_id as text), cast(round(unixepoch('subsec') * 1000) as integer)
  FROM issues WHERE assignee_id IS NOT NULL
) observed
JOIN users u ON u.organisation_id = observed.organisation_id AND cast(u.id as text) = observed.user_id
WHERE u.agent_rank IS NOT NULL
GROUP BY observed.organisation_id, observed.issue_id, u.id;
