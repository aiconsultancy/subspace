ALTER TABLE "project_documents" ADD COLUMN "home_issue_id" uuid;
--> statement-breakpoint
ALTER TABLE "project_document_revisions" ADD COLUMN "note" text;
--> statement-breakpoint
ALTER TABLE "project_documents" DROP CONSTRAINT "project_documents_one_home", ADD CONSTRAINT "project_documents_one_home" CHECK ((case when "home_project_id" is null then 0 else 1 end) +
          (case when "home_initiative_id" is null then 0 else 1 end) +
          (case when "home_issue_id" is null then 0 else 1 end) <= 1);
--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_3RBQ1qVf8wF1_fkey" FOREIGN KEY ("organisation_id","home_issue_id") REFERENCES "issues"("organisation_id","id") ON DELETE CASCADE;
--> statement-breakpoint
INSERT INTO project_documents
  (id, organisation_id, home_issue_id, type_id, author_id, version, revision_number, archived_at, created_at)
SELECT id, organisation_id, issue_id, document_type_id, author_id, current_revision, current_revision, archived_at, created_at
FROM issue_documents;
--> statement-breakpoint
INSERT INTO project_document_revisions
  (organisation_id, document_id, number, title, content, note, author_id, created_at)
SELECT organisation_id, document_id, number, title, content, note, author_id, created_at
FROM issue_document_revisions;
--> statement-breakpoint
ALTER TABLE "document_drafts" ADD COLUMN "document_id" uuid;
--> statement-breakpoint
UPDATE document_drafts SET document_id = coalesce(issue_document_id, project_document_id);
--> statement-breakpoint
ALTER TABLE document_drafts ALTER COLUMN document_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "document_drafts" DROP CONSTRAINT "document_drafts_MmmEUr05DWTz_fkey";
--> statement-breakpoint
ALTER TABLE "document_drafts" DROP CONSTRAINT "document_drafts_moqFBnvCOAHv_fkey";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP CONSTRAINT "issue_documents_FhvK68IYJKhb_fkey";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP CONSTRAINT "issue_documents_NwDkd7ehK4Xn_fkey";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP CONSTRAINT "issue_documents_uVGVdG1VBtpn_fkey";
--> statement-breakpoint
ALTER TABLE "issue_reviews" DROP CONSTRAINT "issue_reviews_kbj1XY76mGHW_fkey";
--> statement-breakpoint
ALTER TABLE "document_drafts" DROP CONSTRAINT "document_drafts_organisation_id_issue_document_id_author_id_unique";
--> statement-breakpoint
ALTER TABLE "document_drafts" DROP CONSTRAINT "document_drafts_organisation_id_project_document_id_author_id_unique";
--> statement-breakpoint
ALTER TABLE "document_drafts" DROP CONSTRAINT "document_drafts_one_document";
--> statement-breakpoint
ALTER TABLE "document_drafts" DROP COLUMN "issue_document_id";
--> statement-breakpoint
ALTER TABLE "document_drafts" DROP COLUMN "project_document_id";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP COLUMN "issue_id";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP COLUMN "document_type_id";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP COLUMN "author_id";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP COLUMN "current_revision";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP COLUMN "archived_at";
--> statement-breakpoint
ALTER TABLE "issue_documents" DROP COLUMN "created_at";
--> statement-breakpoint
ALTER TABLE "issue_documents" ALTER COLUMN "id" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "document_drafts" ADD CONSTRAINT "document_drafts_organisation_id_document_id_author_id_unique" UNIQUE("organisation_id","document_id","author_id");
--> statement-breakpoint
ALTER TABLE "document_drafts" ADD CONSTRAINT "document_drafts_PvDIblcTzvMT_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "issue_documents" ADD CONSTRAINT "issue_documents_FpKwFehmuv3D_fkey" FOREIGN KEY ("organisation_id","id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "issue_reviews" ADD CONSTRAINT "issue_reviews_BPHKNtOFxWmW_fkey" FOREIGN KEY ("organisation_id","document_id","document_revision") REFERENCES "project_document_revisions"("organisation_id","document_id","number") ON DELETE CASCADE;
--> statement-breakpoint
CREATE INDEX "project_documents_home_issue_idx" ON "project_documents" ("organisation_id","home_issue_id") WHERE "home_issue_id" is not null;
--> statement-breakpoint
CREATE INDEX "project_documents_core_idx" ON "project_documents" ("organisation_id","id") WHERE "home_issue_id" is null;
--> statement-breakpoint
DROP TABLE issue_document_revisions;
