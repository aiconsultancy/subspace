ALTER TABLE "project_documents" ADD COLUMN "parent_id" uuid;--> statement-breakpoint
ALTER TABLE "project_documents" ADD COLUMN "rank" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
-- Preserve creation order within each home, with a stable tie-break.
WITH positions AS (
  SELECT id, row_number() OVER (
    PARTITION BY organisation_id, home_project_id, home_initiative_id ORDER BY created_at, id
  ) * 1048576 AS rank
  FROM project_documents WHERE home_issue_id IS NULL
)
UPDATE project_documents SET rank = positions.rank FROM positions WHERE project_documents.id = positions.id;
--> statement-breakpoint
CREATE INDEX "project_documents_sibling_idx" ON "project_documents" ("organisation_id","parent_id","rank","id");--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_parent_id_project_documents_id_fkey" FOREIGN KEY ("parent_id") REFERENCES "project_documents"("id");
