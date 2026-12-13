CREATE TABLE "evidence_write_retries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"key" text NOT NULL,
	"target_id" uuid,
	"result_id" uuid,
	"media_ids" jsonb NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_write_retries_add_key" ON "evidence_write_retries" ("organisation_id","actor_id","key") WHERE "target_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "evidence_write_retries_edit_key" ON "evidence_write_retries" ("organisation_id","target_id","actor_id","key") WHERE "target_id" is not null;--> statement-breakpoint
CREATE INDEX "evidence_write_retries_pending_target" ON "evidence_write_retries" ("organisation_id","target_id") WHERE "result_id" is null;--> statement-breakpoint
ALTER TABLE "evidence_write_retries" ADD CONSTRAINT "evidence_write_retries_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evidence_write_retries" ADD CONSTRAINT "evidence_write_retries_l4MF9SWh6U4B_fkey" FOREIGN KEY ("organisation_id","issue_id") REFERENCES "issues"("organisation_id","id") ON DELETE CASCADE;
--> statement-breakpoint
-- Preserve published MCP edits, whose retries previously used their first image's key.
-- The activity source distinguishes these from REST single-image writes.
INSERT INTO evidence_write_retries
  (id, organisation_id, issue_id, actor_id, key, target_id, result_id, media_ids)
SELECT u.id, u.organisation_id, u.issue_id, u.uploaded_by_id, u.idempotency_key,
       u.evidence_id, u.evidence_id, jsonb_build_array(u.id)
FROM uploads u
WHERE u.kind = 'evidence' AND u.evidence_id IS NOT NULL AND u.idempotency_key IS NOT NULL
  AND u.state <> 'pending'
  AND EXISTS (
    SELECT 1 FROM issue_activity a
    WHERE a.organisation_id = u.organisation_id AND a.issue_id = u.issue_id
      AND a.actor_id = u.uploaded_by_id AND a.kind = 'evidence.edited' AND a.source = 'mcp'
      AND a.data ->> 'addedMediaId' = CAST(u.id AS text)
  );
