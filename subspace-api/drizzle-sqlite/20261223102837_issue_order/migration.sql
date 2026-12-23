ALTER TABLE `issues` ADD `project_rank` integer DEFAULT 1048576 NOT NULL;--> statement-breakpoint
ALTER TABLE `issues` ADD `sub_issue_rank` integer;--> statement-breakpoint
UPDATE issues SET project_rank = cast(number as bigint) * 1048576;--> statement-breakpoint
WITH positions AS (
  SELECT id, row_number() OVER (PARTITION BY organisation_id, parent_id ORDER BY number, id) * 1048576 AS rank
  FROM issues WHERE parent_id IS NOT NULL
)
UPDATE issues SET sub_issue_rank = positions.rank FROM positions WHERE issues.id = positions.id;--> statement-breakpoint
DROP INDEX issues_manual_order_idx;--> statement-breakpoint
CREATE INDEX issues_manual_order_idx ON issues (organisation_id, project_rank, id);--> statement-breakpoint
DROP INDEX issues_parent_order_idx;--> statement-breakpoint
CREATE INDEX issues_parent_order_idx ON issues (organisation_id, parent_id, sub_issue_rank, id);--> statement-breakpoint
DROP INDEX issues_priority_order_idx;--> statement-breakpoint
CREATE INDEX issues_priority_order_idx ON issues (organisation_id, coalesce(nullif(priority, 0), 5), coalesce(cast(julianday(due_date) - 2440587.5 as integer), 4000000), created_at, id);--> statement-breakpoint
CREATE INDEX `issues_project_order_idx` ON `issues` (`organisation_id`,`project_id`,`project_rank`,`id`);
