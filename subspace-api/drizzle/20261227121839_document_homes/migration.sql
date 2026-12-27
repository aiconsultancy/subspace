ALTER TABLE "project_document_revisions" ADD COLUMN "id" uuid DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "project_documents" ADD COLUMN "home_project_id" uuid;--> statement-breakpoint
ALTER TABLE "project_documents" ADD COLUMN "home_initiative_id" uuid;--> statement-breakpoint
UPDATE project_documents AS document
SET home_project_id = project.id
FROM projects AS project
WHERE project.organisation_id = document.organisation_id
  AND array_ndims(document.source_project_ids) = 1
  AND cardinality(document.source_project_ids) = 1
  AND project.id = document.source_project_ids[array_lower(document.source_project_ids, 1)];
--> statement-breakpoint
UPDATE project_document_revisions AS revision
SET author_id = document.author_id
FROM project_documents AS document
WHERE revision.organisation_id = document.organisation_id
  AND revision.document_id = document.id
  AND revision.number = 1
  AND revision.author_id IS NULL;
--> statement-breakpoint
ALTER TABLE "project_document_revisions" ADD CONSTRAINT "project_document_revisions_organisation_id_id_unique" UNIQUE("organisation_id","id");--> statement-breakpoint
CREATE INDEX "project_documents_home_project_idx" ON "project_documents" ("organisation_id","home_project_id");--> statement-breakpoint
CREATE INDEX "project_documents_home_initiative_idx" ON "project_documents" ("organisation_id","home_initiative_id");--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_ZM41S7YmSr7t_fkey" FOREIGN KEY ("organisation_id","home_project_id") REFERENCES "projects"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_9Ql3QPzZ7Utz_fkey" FOREIGN KEY ("organisation_id","home_initiative_id") REFERENCES "initiatives"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_one_home" CHECK ("home_project_id" is null or "home_initiative_id" is null);
