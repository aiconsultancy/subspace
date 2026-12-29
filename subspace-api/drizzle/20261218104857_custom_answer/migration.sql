ALTER TABLE "decision_answer_changes" ADD COLUMN "from_custom_answer" text;--> statement-breakpoint
ALTER TABLE "decision_answer_changes" ADD COLUMN "to_custom_answer" text;--> statement-breakpoint
ALTER TABLE "project_decisions" ADD COLUMN "custom_answer" text;
