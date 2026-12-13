PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_uploads` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`issue_id` text,
	`project_id` text,
	`evidence_id` text,
	`source_issue_id` text,
	`chat_source_verified` integer DEFAULT false NOT NULL,
	`client_id` text,
	`idempotency_key` text,
	`uploaded_by_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`file_name` text NOT NULL,
	`content_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`expires_at` integer,
	`purged_at` integer,
	`write_lease_until` integer,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_uploads_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_uploads_organisation_id_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`) REFERENCES `issues`(`organisation_id`,`id`),
	CONSTRAINT `fk_uploads_organisation_id_issue_id_evidence_id_issue_evidence_organisation_id_issue_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`,`evidence_id`) REFERENCES `issue_evidence`(`organisation_id`,`issue_id`,`id`),
	CONSTRAINT `fk_uploads_organisation_id_source_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`source_issue_id`) REFERENCES `issues`(`organisation_id`,`id`),
	CONSTRAINT `fk_uploads_organisation_id_project_id_projects_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`project_id`) REFERENCES `projects`(`organisation_id`,`id`),
	CONSTRAINT `fk_uploads_organisation_id_uploaded_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`uploaded_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `uploads_organisation_id_client_id_unique` UNIQUE(`organisation_id`,`client_id`),
	CONSTRAINT "uploads_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_issue_id_uuid" CHECK("issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_project_id_uuid" CHECK("project_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_evidence_id_uuid" CHECK("evidence_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_source_issue_id_uuid" CHECK("source_issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_client_id_uuid" CHECK("client_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_uploaded_by_id_uuid" CHECK("uploaded_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_kind_enum" CHECK("kind" in ('chat', 'image', 'file', 'evidence', 'project')),
	CONSTRAINT "uploads_state_enum" CHECK("state" in ('pending', 'ready', 'removed', 'deleted')),
	CONSTRAINT "uploads_chat_source_verified_bool" CHECK("chat_source_verified" in (0, 1)),
	CONSTRAINT "upload_ownership" CHECK((
    ("kind" = 'chat' and "issue_id" is null and "project_id" is null and ("client_id" is not null or "state" = 'deleted') and "expires_at" is not null and "evidence_id" is null)
    or
    ("kind" in ('image', 'file') and "issue_id" is not null and "project_id" is null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'project' and "issue_id" is null and "project_id" is not null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'evidence' and "issue_id" is not null and "project_id" is null and ("evidence_id" is not null or "state" in ('pending', 'deleted')) and "client_id" is null and "expires_at" is null)
  )),
	CONSTRAINT "upload_size" CHECK("size_bytes" between 1 and 25000000)
);
--> statement-breakpoint
INSERT INTO `__new_uploads`(`id`, `organisation_id`, `issue_id`, `project_id`, `evidence_id`, `source_issue_id`, `chat_source_verified`, `client_id`, `idempotency_key`, `uploaded_by_id`, `kind`, `state`, `file_name`, `content_type`, `size_bytes`, `sha256`, `expires_at`, `purged_at`, `created_at`) SELECT `id`, `organisation_id`, `issue_id`, `project_id`, `evidence_id`, `source_issue_id`, `chat_source_verified`, `client_id`, `idempotency_key`, `uploaded_by_id`, `kind`, `state`, `file_name`, `content_type`, `size_bytes`, `sha256`, `expires_at`, `purged_at`, `created_at` FROM `uploads`;--> statement-breakpoint
DROP TABLE `uploads`;--> statement-breakpoint
ALTER TABLE `__new_uploads` RENAME TO `uploads`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `uploads_organisation_id_issue_id_kind_index` ON `uploads` (`organisation_id`,`issue_id`,`kind`);--> statement-breakpoint
CREATE INDEX `uploads_organisation_id_evidence_id_index` ON `uploads` (`organisation_id`,`evidence_id`);--> statement-breakpoint
CREATE INDEX `uploads_organisation_id_project_id_state_index` ON `uploads` (`organisation_id`,`project_id`,`state`);--> statement-breakpoint
CREATE UNIQUE INDEX `uploads_evidence_uploader_key_unique` ON `uploads` (`organisation_id`,`evidence_id`,`uploaded_by_id`,`idempotency_key`) WHERE "uploads"."idempotency_key" is not null;
