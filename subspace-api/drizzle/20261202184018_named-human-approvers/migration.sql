ALTER TABLE "initiative_stakeholders" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "human_approval_approvers" jsonb DEFAULT '{}' NOT NULL;--> statement-breakpoint
ALTER TABLE "initiative_stakeholders" ADD CONSTRAINT "initiative_stakeholders_FcDApj3P2iEd_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id");
