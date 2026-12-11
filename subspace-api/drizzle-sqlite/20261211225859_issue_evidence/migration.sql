CREATE TABLE `issue_evidence` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`title` text NOT NULL,
	`note` text,
	`pull_request_url` text,
	`commit_sha` text,
	`created_by_id` text NOT NULL,
	`updated_by_id` text,
	`removed_by_id` text,
	`source` text DEFAULT 'rest' NOT NULL,
	`relayed_crew` text,
	`version` integer DEFAULT 1 NOT NULL,
	`removed_at` integer,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	`updated_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_issue_evidence_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_evidence_organisation_id_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`) REFERENCES `issues`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_evidence_organisation_id_created_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`created_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_issue_evidence_organisation_id_updated_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`updated_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_issue_evidence_organisation_id_removed_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`removed_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `issue_evidence_organisation_id_issue_id_id_unique` UNIQUE(`organisation_id`,`issue_id`,`id`),
	CONSTRAINT "issue_evidence_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_evidence_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_evidence_issue_id_uuid" CHECK("issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_evidence_created_by_id_uuid" CHECK("created_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_evidence_updated_by_id_uuid" CHECK("updated_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_evidence_removed_by_id_uuid" CHECK("removed_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_evidence_source_enum" CHECK("source" in ('rest', 'mcp')),
	CONSTRAINT "issue_evidence_relayed_crew_json" CHECK(json_valid("relayed_crew") and json_type("relayed_crew") = 'object')
);
--> statement-breakpoint
ALTER TABLE `uploads` ADD `evidence_id` text;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_uploads` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`issue_id` text,
	`evidence_id` text,
	`source_issue_id` text,
	`chat_source_verified` integer DEFAULT false NOT NULL,
	`client_id` text,
	`uploaded_by_id` text NOT NULL,
	`kind` text NOT NULL,
	`state` text DEFAULT 'pending' NOT NULL,
	`file_name` text NOT NULL,
	`content_type` text NOT NULL,
	`size_bytes` integer NOT NULL,
	`sha256` text NOT NULL,
	`expires_at` integer,
	`purged_at` integer,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_uploads_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_uploads_organisation_id_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`) REFERENCES `issues`(`organisation_id`,`id`),
	CONSTRAINT `fk_uploads_organisation_id_issue_id_evidence_id_issue_evidence_organisation_id_issue_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`,`evidence_id`) REFERENCES `issue_evidence`(`organisation_id`,`issue_id`,`id`),
	CONSTRAINT `fk_uploads_organisation_id_source_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`source_issue_id`) REFERENCES `issues`(`organisation_id`,`id`),
	CONSTRAINT `fk_uploads_organisation_id_uploaded_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`uploaded_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `uploads_organisation_id_client_id_unique` UNIQUE(`organisation_id`,`client_id`),
	CONSTRAINT "uploads_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_issue_id_uuid" CHECK("issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_evidence_id_uuid" CHECK("evidence_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_source_issue_id_uuid" CHECK("source_issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_client_id_uuid" CHECK("client_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_uploaded_by_id_uuid" CHECK("uploaded_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "uploads_kind_enum" CHECK("kind" in ('chat', 'image', 'file', 'evidence')),
	CONSTRAINT "uploads_state_enum" CHECK("state" in ('pending', 'ready', 'removed', 'deleted')),
	CONSTRAINT "uploads_chat_source_verified_bool" CHECK("chat_source_verified" in (0, 1)),
	CONSTRAINT "upload_ownership" CHECK((
    ("kind" = 'chat' and "issue_id" is null and "client_id" is not null and "expires_at" is not null and "evidence_id" is null)
    or
    ("kind" in ('image', 'file') and "issue_id" is not null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'evidence' and "issue_id" is not null and "evidence_id" is not null and "client_id" is null and "expires_at" is null)
  )),
	CONSTRAINT "upload_size" CHECK("size_bytes" between 1 and 25000000)
);
--> statement-breakpoint
INSERT INTO `__new_uploads`(`id`, `organisation_id`, `issue_id`, `source_issue_id`, `chat_source_verified`, `client_id`, `uploaded_by_id`, `kind`, `state`, `file_name`, `content_type`, `size_bytes`, `sha256`, `expires_at`, `purged_at`, `created_at`) SELECT `id`, `organisation_id`, `issue_id`, `source_issue_id`, `chat_source_verified`, `client_id`, `uploaded_by_id`, `kind`, `state`, `file_name`, `content_type`, `size_bytes`, `sha256`, `expires_at`, `purged_at`, `created_at` FROM `uploads`;--> statement-breakpoint
DROP TABLE `uploads`;--> statement-breakpoint
ALTER TABLE `__new_uploads` RENAME TO `uploads`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `uploads_organisation_id_issue_id_kind_index` ON `uploads` (`organisation_id`,`issue_id`,`kind`);--> statement-breakpoint
CREATE INDEX `uploads_organisation_id_evidence_id_index` ON `uploads` (`organisation_id`,`evidence_id`);--> statement-breakpoint
CREATE INDEX `issue_evidence_organisation_id_issue_id_created_at_index` ON `issue_evidence` (`organisation_id`,`issue_id`,`created_at`);
