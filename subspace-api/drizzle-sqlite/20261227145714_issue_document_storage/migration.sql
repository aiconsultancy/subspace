CREATE TABLE `__new_project_documents` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`source_project_ids` text DEFAULT '[]' NOT NULL,
	`home_project_id` text,
	`home_initiative_id` text,
	`home_issue_id` text,
	`type_id` text,
	`author_id` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`revision_number` integer DEFAULT 1 NOT NULL,
	`archived_at` integer,
	`archived_by_id` text,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_project_documents_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_documents_organisation_id_home_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`home_issue_id`) REFERENCES `issues`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_documents_organisation_id_home_project_id_projects_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`home_project_id`) REFERENCES `projects`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_documents_organisation_id_home_initiative_id_initiatives_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`home_initiative_id`) REFERENCES `initiatives`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_documents_organisation_id_type_id_project_document_types_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`type_id`) REFERENCES `project_document_types`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_documents_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_documents_organisation_id_archived_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`archived_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `project_documents_organisation_id_id_unique` UNIQUE(`organisation_id`,`id`),
	CONSTRAINT "project_documents_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_type_id_uuid" CHECK("type_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_home_project_id_uuid" CHECK("home_project_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_home_initiative_id_uuid" CHECK("home_initiative_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_home_issue_id_uuid" CHECK("home_issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_archived_by_id_uuid" CHECK("archived_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_source_project_ids_json" CHECK(json_valid("source_project_ids") and json_type("source_project_ids") = 'array'),
	CONSTRAINT "project_documents_one_home" CHECK((case when "home_project_id" is null then 0 else 1 end) +
          (case when "home_initiative_id" is null then 0 else 1 end) +
          (case when "home_issue_id" is null then 0 else 1 end) <= 1)
);
--> statement-breakpoint
INSERT INTO `__new_project_documents`(`id`, `organisation_id`, `source_project_ids`, `home_project_id`, `home_initiative_id`, `type_id`, `author_id`, `version`, `revision_number`, `archived_at`, `archived_by_id`, `created_at`) SELECT `id`, `organisation_id`, `source_project_ids`, `home_project_id`, `home_initiative_id`, `type_id`, `author_id`, `version`, `revision_number`, `archived_at`, `archived_by_id`, `created_at` FROM `project_documents`;
--> statement-breakpoint
INSERT INTO __new_project_documents
    (id, organisation_id, home_issue_id, type_id, author_id, version, revision_number, archived_at, created_at)
  SELECT id, organisation_id, issue_id, document_type_id, author_id, current_revision, current_revision, archived_at, created_at
  FROM issue_documents;
--> statement-breakpoint
CREATE TABLE `__new_project_document_revisions` (
	`id` text DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`document_id` text NOT NULL,
	`number` integer NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`note` text,
	`author_id` text,
	`restored_from_number` integer,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `project_document_revisions_pk` PRIMARY KEY(`organisation_id`, `document_id`, `number`),
	CONSTRAINT `fk_project_document_revisions_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_document_revisions_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_document_revisions_organisation_id_document_id_project_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`document_id`) REFERENCES `__new_project_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `project_document_revisions_organisation_id_id_unique` UNIQUE(`organisation_id`,`id`),
	CONSTRAINT "project_document_revisions_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_document_id_uuid" CHECK("document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
INSERT INTO __new_project_document_revisions
    (id, organisation_id, document_id, number, title, content, author_id, restored_from_number, created_at)
  SELECT id, organisation_id, document_id, number, title, content, author_id, restored_from_number, created_at
  FROM project_document_revisions;
--> statement-breakpoint
INSERT INTO __new_project_document_revisions
    (organisation_id, document_id, number, title, content, note, author_id, created_at)
  SELECT organisation_id, document_id, number, title, content, note, author_id, created_at
  FROM issue_document_revisions;
--> statement-breakpoint
-- Copy reviews and drafts before dropping any parent they formerly referenced.
CREATE TABLE `__new_issue_reviews` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`kind` text NOT NULL,
	`model` text NOT NULL,
	`reasoning` text,
	`verdict` text NOT NULL,
	`subject` text,
	`revision` text,
	`document_id` text,
	`document_revision` integer,
	`notes` text,
	`recorded_by_id` text NOT NULL,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_issue_reviews_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_reviews_organisation_id_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`) REFERENCES `issues`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_reviews_organisation_id_recorded_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`recorded_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_issue_reviews_organisation_id_document_id_document_revision_project_document_revisions_organisation_id_document_id_number_fk` FOREIGN KEY (`organisation_id`,`document_id`,`document_revision`) REFERENCES `__new_project_document_revisions`(`organisation_id`,`document_id`,`number`) ON DELETE CASCADE,
	CONSTRAINT "issue_reviews_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_reviews_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_reviews_issue_id_uuid" CHECK("issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_reviews_document_id_uuid" CHECK("document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_reviews_recorded_by_id_uuid" CHECK("recorded_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_reviews_kind_enum" CHECK("kind" in ('spec', 'requirements', 'design', 'general')),
	CONSTRAINT "issue_reviews_reasoning_enum" CHECK("reasoning" in ('minimal', 'low', 'medium', 'high', 'xhigh', 'max')),
	CONSTRAINT "issue_reviews_verdict_enum" CHECK("verdict" in ('approved', 'changesRequested', 'commented')),
	CONSTRAINT "review_document_revision" CHECK(("document_id" is null) = ("document_revision" is null))
);
--> statement-breakpoint
INSERT INTO `__new_issue_reviews`(`id`, `organisation_id`, `issue_id`, `kind`, `model`, `reasoning`, `verdict`, `subject`, `revision`, `document_id`, `document_revision`, `notes`, `recorded_by_id`, `created_at`) SELECT `id`, `organisation_id`, `issue_id`, `kind`, `model`, `reasoning`, `verdict`, `subject`, `revision`, `document_id`, `document_revision`, `notes`, `recorded_by_id`, `created_at` FROM `issue_reviews`;
--> statement-breakpoint
DROP TABLE `issue_reviews`;
--> statement-breakpoint
CREATE TABLE `__new_document_drafts` (
	`organisation_id` text NOT NULL,
	`author_id` text NOT NULL,
	`document_id` text NOT NULL,
	`token` text NOT NULL,
	`base_revision` integer NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	CONSTRAINT `fk_document_drafts_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_drafts_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_drafts_organisation_id_document_id_project_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`document_id`) REFERENCES `__new_project_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `document_drafts_organisation_id_document_id_author_id_unique` UNIQUE(`organisation_id`,`document_id`,`author_id`),
	CONSTRAINT "document_drafts_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_document_id_uuid" CHECK("document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_drafts_token_uuid" CHECK("token" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
INSERT INTO __new_document_drafts (organisation_id, author_id, document_id, token, base_revision, title, content)
  SELECT organisation_id, author_id, coalesce(issue_document_id, project_document_id), token, base_revision, title, content
  FROM document_drafts;
--> statement-breakpoint
DROP TABLE `document_drafts`;
--> statement-breakpoint
CREATE TABLE `__new_issue_documents` (
	`id` text PRIMARY KEY NOT NULL,
	`organisation_id` text NOT NULL,
	`original_project_id` text NOT NULL,
	`reference` text NOT NULL,
	`type` text NOT NULL,
	`subtype` text,
	`updated_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_issue_documents_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_documents_organisation_id_id_project_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`id`) REFERENCES `__new_project_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_issue_documents_organisation_id_original_project_id_projects_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`original_project_id`) REFERENCES `projects`(`organisation_id`,`id`),
	CONSTRAINT `issue_documents_organisation_id_id_unique` UNIQUE(`organisation_id`,`id`),
	CONSTRAINT `issue_documents_organisation_id_reference_unique` UNIQUE(`organisation_id`,`reference`),
	CONSTRAINT "issue_documents_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_documents_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_documents_original_project_id_uuid" CHECK("original_project_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "issue_documents_type_enum" CHECK("type" in ('spec', 'requirements', 'design', 'general'))
);
--> statement-breakpoint
INSERT INTO `__new_issue_documents`(`id`, `organisation_id`, `original_project_id`, `reference`, `type`, `subtype`, `updated_at`) SELECT `id`, `organisation_id`, `original_project_id`, `reference`, `type`, `subtype`, `updated_at` FROM `issue_documents`;
--> statement-breakpoint
DROP TABLE issue_document_revisions;
--> statement-breakpoint
DROP TABLE `issue_documents`;
--> statement-breakpoint
DROP TABLE project_document_revisions;
--> statement-breakpoint
-- Preserve links even with foreign key enforcement enabled during the rebuild.
CREATE TEMP TABLE saved_project_document_references AS SELECT * FROM project_document_references;
--> statement-breakpoint
DELETE FROM project_document_references;
--> statement-breakpoint
CREATE TEMP TABLE saved_issue_document_references AS SELECT * FROM issue_document_references;
--> statement-breakpoint
DELETE FROM issue_document_references;
--> statement-breakpoint
DROP TABLE `project_documents`;
--> statement-breakpoint
-- Update child foreign keys during the rename even when the migration runner disables enforcement.
PRAGMA legacy_alter_table = OFF;
--> statement-breakpoint
ALTER TABLE `__new_project_documents` RENAME TO `project_documents`;
--> statement-breakpoint
ALTER TABLE __new_project_document_revisions RENAME TO project_document_revisions;
--> statement-breakpoint
ALTER TABLE `__new_issue_documents` RENAME TO `issue_documents`;
--> statement-breakpoint
ALTER TABLE `__new_issue_reviews` RENAME TO `issue_reviews`;
--> statement-breakpoint
ALTER TABLE `__new_document_drafts` RENAME TO `document_drafts`;
--> statement-breakpoint
INSERT INTO project_document_references SELECT * FROM saved_project_document_references;
--> statement-breakpoint
INSERT INTO issue_document_references SELECT * FROM saved_issue_document_references;
--> statement-breakpoint
DROP TABLE saved_project_document_references;
--> statement-breakpoint
DROP TABLE saved_issue_document_references;
--> statement-breakpoint
CREATE INDEX `project_documents_home_project_idx` ON `project_documents` (`organisation_id`,`home_project_id`);
--> statement-breakpoint
CREATE INDEX `project_documents_home_initiative_idx` ON `project_documents` (`organisation_id`,`home_initiative_id`);
--> statement-breakpoint
CREATE INDEX `project_documents_home_issue_idx` ON `project_documents` (`organisation_id`,`home_issue_id`) WHERE "project_documents"."home_issue_id" is not null;
--> statement-breakpoint
CREATE INDEX `project_documents_core_idx` ON `project_documents` (`organisation_id`,`id`) WHERE "project_documents"."home_issue_id" is null;
--> statement-breakpoint
CREATE INDEX `issue_reviews_organisation_id_issue_id_created_at_index` ON `issue_reviews` (`organisation_id`,`issue_id`,`created_at`);
--> statement-breakpoint
CREATE TRIGGER project_documents_source_project_ids_uuid
AFTER INSERT ON project_documents
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.source_project_ids)
  WHERE type <> 'text'
    OR length(CAST(value AS BLOB)) <> 36
    OR substr(value, 9, 1) <> '-' OR substr(value, 14, 1) <> '-'
    OR substr(value, 19, 1) <> '-' OR substr(value, 24, 1) <> '-'
    OR length(replace(value, '-', '')) <> 32
    OR replace(value, '-', '') GLOB '*[^0-9a-f]*'
)
BEGIN
  SELECT raise(ABORT, 'project_documents_source_project_ids_uuid');
END;
--> statement-breakpoint
CREATE TRIGGER project_documents_source_project_ids_uuid_update
AFTER UPDATE OF source_project_ids ON project_documents
WHEN EXISTS (
  SELECT 1 FROM json_each(NEW.source_project_ids)
  WHERE type <> 'text'
    OR length(CAST(value AS BLOB)) <> 36
    OR substr(value, 9, 1) <> '-' OR substr(value, 14, 1) <> '-'
    OR substr(value, 19, 1) <> '-' OR substr(value, 24, 1) <> '-'
    OR length(replace(value, '-', '')) <> 32
    OR replace(value, '-', '') GLOB '*[^0-9a-f]*'
)
BEGIN
  SELECT raise(ABORT, 'project_documents_source_project_ids_uuid');
END;
