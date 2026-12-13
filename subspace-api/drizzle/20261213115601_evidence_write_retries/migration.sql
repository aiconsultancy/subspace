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
