CREATE TABLE `document_drafts` (
	`organisation_id` text NOT NULL,
	`author_id` text NOT NULL,
	`issue_document_id` text,
	`project_document_id` text,
	`token` text NOT NULL,
	`base_revision` integer NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	CONSTRAINT `fk_document_drafts_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_drafts_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_drafts_organisation_id_issue_document_id_issue_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_document_id`) REFERENCES `issue_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_drafts_organisation_id_project_document_id_project_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`project_document_id`) REFERENCES `project_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `document_drafts_organisation_id_issue_document_id_author_id_unique` UNIQUE(`organisation_id`,`issue_document_id`,`author_id`),
	CONSTRAINT `document_drafts_organisation_id_project_document_id_author_id_unique` UNIQUE(`organisation_id`,`project_document_id`,`author_id`),
	CONSTRAINT "document_drafts_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_issue_document_id_uuid" CHECK("issue_document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_project_document_id_uuid" CHECK("project_document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_token_uuid" CHECK("token" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_one_document" CHECK(("issue_document_id" is null) <> ("project_document_id" is null))
);
--> statement-breakpoint
CREATE TABLE `__new_project_document_revisions` (
	`organisation_id` text NOT NULL,
	`document_id` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`author_id` text,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `project_document_revisions_pk` PRIMARY KEY(`organisation_id`, `document_id`, `number`),
	CONSTRAINT `fk_project_document_revisions_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_document_revisions_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_document_revisions_organisation_id_document_id_project_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`document_id`) REFERENCES `project_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "project_document_revisions_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_document_id_uuid" CHECK("document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
INSERT INTO `__new_project_document_revisions`(`organisation_id`, `document_id`, `number`, `title`, `content`, `created_at`) SELECT `organisation_id`, `document_id`, `number`, `title`, `content`, `created_at` FROM `project_document_revisions`;--> statement-breakpoint
DROP TABLE `project_document_revisions`;--> statement-breakpoint
ALTER TABLE `__new_project_document_revisions` RENAME TO `project_document_revisions`;
