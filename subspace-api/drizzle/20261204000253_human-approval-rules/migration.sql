ALTER TABLE "project_decisions" ADD COLUMN "approval_progress" jsonb;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "human_approval_rules" jsonb DEFAULT '{}' NOT NULL;
