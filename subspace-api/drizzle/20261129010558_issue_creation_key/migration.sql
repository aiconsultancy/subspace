ALTER TABLE "issues" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "issues_creation_key_idx" ON "issues" ("organisation_id","created_by_id","idempotency_key") WHERE "idempotency_key" is not null;
