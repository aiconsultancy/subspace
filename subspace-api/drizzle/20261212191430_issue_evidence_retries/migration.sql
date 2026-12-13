ALTER TABLE "issue_evidence" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
ALTER TABLE "issue_evidence" ADD COLUMN "media_revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "idempotency_key" text;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_evidence_creator_key_unique" ON "issue_evidence" ("organisation_id","created_by_id","idempotency_key") WHERE "idempotency_key" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "uploads_evidence_uploader_key_unique" ON "uploads" ("organisation_id","evidence_id","uploaded_by_id","idempotency_key") WHERE "idempotency_key" is not null;
