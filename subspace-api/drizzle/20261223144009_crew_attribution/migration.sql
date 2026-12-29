ALTER TABLE "issue_todos" ADD COLUMN "relayed_crew" jsonb;--> statement-breakpoint
ALTER TABLE "issue_todos" ADD COLUMN "updated_relayed_crew" jsonb;--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "relayed_crew" jsonb;
