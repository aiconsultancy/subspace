ALTER TABLE "issue_documents" ADD COLUMN "document_type_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "required_human_approval_types" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_documents" ADD CONSTRAINT "issue_documents_NwDkd7ehK4Xn_fkey" FOREIGN KEY ("organisation_id","document_type_id") REFERENCES "project_document_types"("organisation_id","id");
