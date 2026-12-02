ALTER TABLE "project_documents" ADD COLUMN "source_project_ids" uuid[] DEFAULT '{}'::uuid[] NOT NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "source_issue_id" uuid;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "chat_source_verified" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_r08n9QX8pVF5_fkey" FOREIGN KEY ("organisation_id","source_issue_id") REFERENCES "issues"("organisation_id","id");
