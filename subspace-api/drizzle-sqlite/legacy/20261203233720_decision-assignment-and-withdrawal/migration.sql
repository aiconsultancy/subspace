ALTER TABLE `project_decisions` ADD `assignee_id` text;--> statement-breakpoint
ALTER TABLE `project_decisions` ADD `primary_issue_id` text;--> statement-breakpoint
ALTER TABLE `project_decisions` ADD `human_response_required` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `project_decisions` ADD `withdrawal_reason` text;--> statement-breakpoint
ALTER TABLE `project_decisions` ADD `withdrawn_at` integer;--> statement-breakpoint
ALTER TABLE `project_decisions` ADD `withdrawn_by_user_id` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_project_decisions` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`identifier` text NOT NULL,
	`project_id` text NOT NULL,
	`recorded_by_id` text NOT NULL,
	`title` text NOT NULL,
	`title_key` text NOT NULL,
	`supersedes_id` text,
	`superseded_by_id` text,
	`decided_on` text NOT NULL,
	`status` text DEFAULT 'proposed' NOT NULL,
	`decision` text NOT NULL,
	`decision_key` text NOT NULL,
	`context` text DEFAULT '' NOT NULL,
	`context_key` text NOT NULL,
	`why` text DEFAULT '' NOT NULL,
	`why_key` text NOT NULL,
	`implications` text DEFAULT '' NOT NULL,
	`implications_key` text NOT NULL,
	`alternatives` text DEFAULT '' NOT NULL,
	`alternatives_key` text NOT NULL,
	`choices` text,
	`selected_option_id` text,
	`answer_notes` text,
	`assignee_id` text,
	`primary_issue_id` text,
	`human_response_required` integer DEFAULT false NOT NULL,
	`withdrawal_reason` text,
	`withdrawn_at` integer,
	`withdrawn_by_user_id` text,
	`chat_expires_at` integer,
	`chat_answer_source` text,
	`tags` text DEFAULT '[]' NOT NULL,
	`made_by_type` text NOT NULL,
	`made_by_user_id` text,
	`made_by_agent_name` text,
	`made_by_agent_rank` text,
	`made_by_agent_model` text,
	`evidence_kind` text,
	`evidence_reference` text,
	`evidence_excerpt` text,
	`accepted_at` integer,
	`accepted_by_user_id` text,
	`rejected_at` integer,
	`rejected_by_user_id` text,
	`version` integer DEFAULT 1 NOT NULL,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_project_decisions_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_decisions_organisation_id_supersedes_id_project_decisions_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`supersedes_id`) REFERENCES `project_decisions`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_decisions_organisation_id_superseded_by_id_project_decisions_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`superseded_by_id`) REFERENCES `project_decisions`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_decisions_organisation_id_project_id_projects_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`project_id`) REFERENCES `projects`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_decisions_organisation_id_assignee_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`assignee_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_decisions_organisation_id_primary_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`primary_issue_id`) REFERENCES `issues`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_decisions_organisation_id_withdrawn_by_user_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`withdrawn_by_user_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_decisions_organisation_id_made_by_user_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`made_by_user_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_decisions_organisation_id_recorded_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`recorded_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `project_decisions_organisation_id_id_unique` UNIQUE(`organisation_id`,`id`),
	CONSTRAINT `project_decisions_organisation_id_identifier_unique` UNIQUE(`organisation_id`,`identifier`),
	CONSTRAINT "project_decisions_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_project_id_uuid" CHECK("project_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_recorded_by_id_uuid" CHECK("recorded_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_supersedes_id_uuid" CHECK("supersedes_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_superseded_by_id_uuid" CHECK("superseded_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_made_by_user_id_uuid" CHECK("made_by_user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_accepted_by_user_id_uuid" CHECK("accepted_by_user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_rejected_by_user_id_uuid" CHECK("rejected_by_user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_assignee_id_uuid" CHECK("assignee_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_primary_issue_id_uuid" CHECK("primary_issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_withdrawn_by_user_id_uuid" CHECK("withdrawn_by_user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_decisions_status_enum" CHECK("status" in ('proposed', 'accepted', 'rejected', 'superseded', 'withdrawn')),
	CONSTRAINT "project_decisions_human_response_required_bool" CHECK("human_response_required" in (0, 1)),
	CONSTRAINT "project_decisions_made_by_type_enum" CHECK("made_by_type" in ('human', 'agent')),
	CONSTRAINT "project_decisions_made_by_agent_rank_enum" CHECK("made_by_agent_rank" in ('rearAdmiral', 'captain', 'crew')),
	CONSTRAINT "project_decisions_evidence_kind_enum" CHECK("evidence_kind" in ('ircMessage', 'teamsMessage', 'subspaceComment', 'documentOrUrl', 'meeting', 'other')),
	CONSTRAINT "project_decisions_decided_on_date" CHECK("decided_on" is date("decided_on")),
	CONSTRAINT "project_decisions_choices_json" CHECK(json_valid("choices") and json_type("choices") = 'object'),
	CONSTRAINT "project_decisions_chat_answer_source_json" CHECK(json_valid("chat_answer_source") and json_type("chat_answer_source") = 'object'),
	CONSTRAINT "project_decisions_tags_json" CHECK(json_valid("tags") and json_type("tags") = 'array')
);
--> statement-breakpoint
INSERT INTO `__new_project_decisions`(`id`, `organisation_id`, `identifier`, `project_id`, `recorded_by_id`, `title`, `title_key`, `supersedes_id`, `superseded_by_id`, `decided_on`, `status`, `decision`, `decision_key`, `context`, `context_key`, `why`, `why_key`, `implications`, `implications_key`, `alternatives`, `alternatives_key`, `choices`, `selected_option_id`, `answer_notes`, `chat_expires_at`, `chat_answer_source`, `tags`, `made_by_type`, `made_by_user_id`, `made_by_agent_name`, `made_by_agent_rank`, `made_by_agent_model`, `evidence_kind`, `evidence_reference`, `evidence_excerpt`, `accepted_at`, `accepted_by_user_id`, `rejected_at`, `rejected_by_user_id`, `version`, `created_at`, `updated_at`) SELECT `id`, `organisation_id`, `identifier`, `project_id`, `recorded_by_id`, `title`, `title_key`, `supersedes_id`, `superseded_by_id`, `decided_on`, `status`, `decision`, `decision_key`, `context`, `context_key`, `why`, `why_key`, `implications`, `implications_key`, `alternatives`, `alternatives_key`, `choices`, `selected_option_id`, `answer_notes`, `chat_expires_at`, `chat_answer_source`, `tags`, `made_by_type`, `made_by_user_id`, `made_by_agent_name`, `made_by_agent_rank`, `made_by_agent_model`, `evidence_kind`, `evidence_reference`, `evidence_excerpt`, `accepted_at`, `accepted_by_user_id`, `rejected_at`, `rejected_by_user_id`, `version`, `created_at`, `updated_at` FROM `project_decisions`;--> statement-breakpoint
DROP TABLE `project_decisions`;--> statement-breakpoint
ALTER TABLE `__new_project_decisions` RENAME TO `project_decisions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `project_decisions_organisation_id_project_id_decided_on_index` ON `project_decisions` (`organisation_id`,`project_id`,`decided_on`);
--> statement-breakpoint
UPDATE "project_decisions"
SET "human_response_required" = true
WHERE "status" = 'proposed'
  AND "choices" IS NULL
  AND EXISTS (
    SELECT 1
    FROM "users"
    WHERE "users"."organisation_id" = "project_decisions"."organisation_id"
      AND "users"."id" = "project_decisions"."recorded_by_id"
      AND "users"."agent_rank" IS NOT NULL
  );
