ALTER TABLE "project_decisions" ADD COLUMN "choices" jsonb;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "selected_option_id" text;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "chat_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "chat_answer_source" jsonb;
