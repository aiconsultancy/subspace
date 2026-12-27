CREATE TABLE "issue_document_references" (
	"organisation_id" uuid,
	"issue_id" uuid,
	"document_id" uuid,
	CONSTRAINT "issue_document_references_pkey" PRIMARY KEY("organisation_id","issue_id","document_id")
);
--> statement-breakpoint
CREATE INDEX "issue_document_references_document_idx" ON "issue_document_references" ("organisation_id","document_id");--> statement-breakpoint
ALTER TABLE "issue_document_references" ADD CONSTRAINT "issue_document_references_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_document_references" ADD CONSTRAINT "issue_document_references_hnI21s2nATUv_fkey" FOREIGN KEY ("organisation_id","issue_id") REFERENCES "issues"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_document_references" ADD CONSTRAINT "issue_document_references_AGq4h9hVWSO9_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;
