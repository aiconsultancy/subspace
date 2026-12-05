ALTER TABLE `project_decisions` ADD COLUMN `approval_progress` text
  CONSTRAINT `project_decisions_approval_progress_json`
  CHECK(json_valid("approval_progress") and json_type("approval_progress") = 'object');--> statement-breakpoint
ALTER TABLE `projects` ADD COLUMN `human_approval_rules` text DEFAULT '{}' NOT NULL
  CONSTRAINT `projects_human_approval_rules_json`
  CHECK(json_valid("human_approval_rules") and json_type("human_approval_rules") = 'object');
