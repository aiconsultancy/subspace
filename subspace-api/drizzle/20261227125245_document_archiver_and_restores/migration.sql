ALTER TABLE "project_document_revisions" ADD COLUMN "restored_from_number" integer;--> statement-breakpoint
ALTER TABLE "project_documents" ADD COLUMN "archived_by_id" uuid;--> statement-breakpoint
CREATE INDEX "project_document_references_document_idx" ON "project_document_references" ("organisation_id","document_id");--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_9mFa4CS9IpT6_fkey" FOREIGN KEY ("organisation_id","archived_by_id") REFERENCES "users"("organisation_id","id");
