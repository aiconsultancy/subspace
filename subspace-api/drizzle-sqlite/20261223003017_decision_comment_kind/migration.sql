-- Add the checks with the second column to preserve existing threads and their foreign keys.
ALTER TABLE "decision_comments" ADD "kind" text DEFAULT 'comment' NOT NULL;--> statement-breakpoint
ALTER TABLE "decision_comments" ADD "needs_attention" integer DEFAULT false NOT NULL
  CONSTRAINT "decision_comments_needs_attention_bool" CHECK("needs_attention" in (0, 1))
  CONSTRAINT "decision_comments_kind" CHECK("kind" in ('comment','update') and ("kind" <> 'update' or not "needs_attention"));
