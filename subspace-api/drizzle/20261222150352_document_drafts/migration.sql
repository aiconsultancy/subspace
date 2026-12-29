CREATE TABLE "document_drafts" (
	"organisation_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"issue_document_id" uuid,
	"project_document_id" uuid,
	"token" uuid NOT NULL,
	"base_revision" integer NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	CONSTRAINT "document_drafts_organisation_id_issue_document_id_author_id_unique" UNIQUE("organisation_id","issue_document_id","author_id"),
	CONSTRAINT "document_drafts_organisation_id_project_document_id_author_id_unique" UNIQUE("organisation_id","project_document_id","author_id"),
	CONSTRAINT "document_drafts_one_document" CHECK (("issue_document_id" is null) <> ("project_document_id" is null))
);
--> statement-breakpoint
ALTER TABLE "project_document_revisions" ADD COLUMN "author_id" uuid;--> statement-breakpoint
ALTER TABLE "document_drafts" ADD CONSTRAINT "document_drafts_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_drafts" ADD CONSTRAINT "document_drafts_gHVF2zzTaclX_fkey" FOREIGN KEY ("organisation_id","author_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_drafts" ADD CONSTRAINT "document_drafts_MmmEUr05DWTz_fkey" FOREIGN KEY ("organisation_id","issue_document_id") REFERENCES "issue_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_drafts" ADD CONSTRAINT "document_drafts_moqFBnvCOAHv_fkey" FOREIGN KEY ("organisation_id","project_document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_document_revisions" ADD CONSTRAINT "project_document_revisions_KthHBPfmgxUl_fkey" FOREIGN KEY ("organisation_id","author_id") REFERENCES "users"("organisation_id","id");
