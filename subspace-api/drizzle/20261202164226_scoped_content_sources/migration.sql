ALTER TABLE "project_documents" ADD COLUMN "source_project_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "source_issue_id" uuid;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_r08n9QX8pVF5_fkey" FOREIGN KEY ("organisation_id","source_issue_id") REFERENCES "issues"("organisation_id","id");
--> statement-breakpoint
UPDATE project_documents AS document
SET source_project_ids = source.projects
FROM (
  SELECT organisation_id, document_id, array_agg(project_id ORDER BY project_id) AS projects
  FROM project_document_references
  GROUP BY organisation_id, document_id
) AS source
WHERE source.organisation_id = document.organisation_id AND source.document_id = document.id;
