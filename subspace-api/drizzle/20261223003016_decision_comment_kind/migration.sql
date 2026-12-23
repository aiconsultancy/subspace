ALTER TABLE "decision_comments" ADD COLUMN "kind" text DEFAULT 'comment' NOT NULL;--> statement-breakpoint
ALTER TABLE "decision_comments" ADD COLUMN "needs_attention" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_kind" CHECK ("kind" in ('comment','update') and ("kind" <> 'update' or not "needs_attention"));
