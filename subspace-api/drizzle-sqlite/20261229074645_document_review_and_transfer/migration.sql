CREATE TABLE `document_review_drafts` (
	`organisation_id` text NOT NULL,
	`home_kind` text NOT NULL,
	`home_id` text NOT NULL,
	`document_id` text NOT NULL,
	`number` integer NOT NULL,
	`policy_version` integer NOT NULL,
	`base_version` integer NOT NULL,
	`base_revision_number` integer NOT NULL,
	`title` text NOT NULL,
	`content` text NOT NULL,
	`restored_from_number` integer,
	`author_id` text NOT NULL,
	`status` text NOT NULL,
	`requester_id` text,
	`reviewer_id` text,
	`feedback` text,
	`passage` text,
	`published_revision_number` integer,
	CONSTRAINT `document_review_drafts_pk` PRIMARY KEY(`organisation_id`, `document_id`, `number`),
	CONSTRAINT `fk_document_review_drafts_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_review_drafts_organisation_id_document_id_project_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`document_id`) REFERENCES `project_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_review_drafts_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_document_review_drafts_organisation_id_requester_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`requester_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_document_review_drafts_organisation_id_reviewer_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`reviewer_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT "document_review_drafts_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_drafts_home_id_uuid" CHECK("home_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_drafts_document_id_uuid" CHECK("document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_drafts_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_drafts_requester_id_uuid" CHECK("requester_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_drafts_reviewer_id_uuid" CHECK("reviewer_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_status" CHECK("status" in ('draft', 'in-review', 'changes-requested', 'approved', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE `document_review_policies` (
	`organisation_id` text NOT NULL,
	`home_kind` text NOT NULL,
	`home_id` text NOT NULL,
	`version` integer NOT NULL,
	`mode` text NOT NULL,
	`reviewer_ids` text NOT NULL,
	CONSTRAINT `document_review_policies_pk` PRIMARY KEY(`organisation_id`, `home_kind`, `home_id`),
	CONSTRAINT `fk_document_review_policies_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "document_review_policies_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_policies_home_id_uuid" CHECK("home_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_review_home" CHECK("home_kind" in ('project', 'initiative')),
	CONSTRAINT "document_review_mode" CHECK("mode" in ('off', 'home-managers', 'named'))
);
--> statement-breakpoint
CREATE TABLE `document_sources` (
	`organisation_id` text NOT NULL,
	`home_kind` text NOT NULL,
	`home_id` text NOT NULL,
	`source_system` text NOT NULL,
	`source_path` text NOT NULL,
	`source_revision` text NOT NULL,
	`document_id` text NOT NULL,
	`sequence` integer NOT NULL,
	`revision_number` integer,
	`draft_number` integer,
	`digest` text NOT NULL,
	CONSTRAINT `document_sources_pk` PRIMARY KEY(`organisation_id`, `home_kind`, `home_id`, `source_system`, `source_path`, `source_revision`),
	CONSTRAINT `fk_document_sources_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_document_sources_organisation_id_document_id_project_documents_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`document_id`) REFERENCES `project_documents`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "document_sources_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_sources_home_id_uuid" CHECK("home_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "document_sources_document_id_uuid" CHECK("document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `one_document_review_request` ON `document_review_drafts` (`organisation_id`,`document_id`) WHERE "document_review_drafts"."status" = 'in-review';--> statement-breakpoint
CREATE UNIQUE INDEX `document_sources_history` ON `document_sources` (`organisation_id`,`document_id`,`sequence`);
