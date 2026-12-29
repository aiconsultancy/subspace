-- Adding the constraints on the new column keeps replies and referencing rows
-- in place with foreign keys enabled.
ALTER TABLE "issue_comments" ADD "kind" text DEFAULT 'comment' NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD "needs_attention" integer DEFAULT false NOT NULL
  CONSTRAINT "issue_comments_needs_attention_bool" CHECK("needs_attention" in (0, 1))
  CONSTRAINT "issue_comments_kind" CHECK("kind" in ('comment','update','status') and
    ("kind" <> 'status' or ("parent_comment_id" is null and not "needs_attention")));--> statement-breakpoint
CREATE UNIQUE INDEX "issue_comments_active_status" ON "issue_comments" ("organisation_id", "issue_id", "author_id")
  WHERE "kind" = 'status' and "deleted_at" is null and "archived_at" is null;
