CREATE TABLE `__new_project_document_revisions` (
	`id` text DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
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
	CONSTRAINT `project_document_revisions_organisation_id_id_unique` UNIQUE(`organisation_id`,`id`),
	CONSTRAINT "project_document_revisions_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_document_id_uuid" CHECK("document_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_document_revisions_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
INSERT INTO `__new_project_document_revisions`
  (organisation_id, document_id, number, title, content, author_id, created_at)
SELECT revision.organisation_id, revision.document_id, revision.number, revision.title, revision.content,
  coalesce(revision.author_id, case when revision.number = 1 then document.author_id end),
  revision.created_at
FROM project_document_revisions AS revision
LEFT JOIN project_documents AS document
  ON document.organisation_id = revision.organisation_id AND document.id = revision.document_id;
--> statement-breakpoint
DROP TABLE `project_document_revisions`;--> statement-breakpoint
ALTER TABLE `__new_project_document_revisions` RENAME TO `project_document_revisions`;--> statement-breakpoint
CREATE TABLE `__new_project_documents` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`source_project_ids` text DEFAULT '[]' NOT NULL,
	`home_project_id` text,
	`home_initiative_id` text,
	`type_id` text,
	`author_id` text NOT NULL,
	`version` integer DEFAULT 1 NOT NULL,
	`revision_number` integer DEFAULT 1 NOT NULL,
	`archived_at` integer,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT `fk_project_documents_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_project_documents_organisation_id_home_project_id_projects_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`home_project_id`) REFERENCES `projects`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_documents_organisation_id_home_initiative_id_initiatives_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`home_initiative_id`) REFERENCES `initiatives`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_documents_organisation_id_type_id_project_document_types_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`type_id`) REFERENCES `project_document_types`(`organisation_id`,`id`),
	CONSTRAINT `fk_project_documents_organisation_id_author_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`author_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `project_documents_organisation_id_id_unique` UNIQUE(`organisation_id`,`id`),
	CONSTRAINT "project_documents_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_type_id_uuid" CHECK("type_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_author_id_uuid" CHECK("author_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_home_project_id_uuid" CHECK("home_project_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_home_initiative_id_uuid" CHECK("home_initiative_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_documents_source_project_ids_json" CHECK(json_valid("source_project_ids") and json_type("source_project_ids") = 'array'),
	CONSTRAINT "project_documents_one_home" CHECK("home_project_id" is null or "home_initiative_id" is null)
);
--> statement-breakpoint
INSERT INTO `__new_project_documents`
  (id, organisation_id, source_project_ids, home_project_id, type_id, author_id, version,
   revision_number, archived_at, created_at)
SELECT document.id, document.organisation_id, document.source_project_ids, project.id,
  document.type_id, document.author_id, document.version, document.revision_number,
  document.archived_at, document.created_at
FROM project_documents AS document
LEFT JOIN projects AS project
  ON project.organisation_id = document.organisation_id
  AND json_array_length(document.source_project_ids) = 1
  AND project.id = json_extract(document.source_project_ids, '$[0]');
--> statement-breakpoint
DROP TABLE `project_documents`;--> statement-breakpoint
ALTER TABLE `__new_project_documents` RENAME TO `project_documents`;--> statement-breakpoint
CREATE INDEX `project_documents_home_project_idx` ON `project_documents` (`organisation_id`,`home_project_id`);--> statement-breakpoint
CREATE INDEX `project_documents_home_initiative_idx` ON `project_documents` (`organisation_id`,`home_initiative_id`);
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
