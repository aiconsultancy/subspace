ALTER TABLE "issue_comments" ADD COLUMN "kind" text DEFAULT 'comment' NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "needs_attention" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "issue_comments_active_status" ON "issue_comments" ("organisation_id","issue_id","author_id") WHERE "kind" = 'status' and "deleted_at" is null and "archived_at" is null;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD CONSTRAINT "issue_comments_kind" CHECK ("kind" in ('comment','update','status') and ("kind" <> 'status' or ("parent_comment_id" is null and not "needs_attention")));--> statement-breakpoint
-- Keep the existing audit and live comment triggers for all kinds. Skip inbox
-- delivery for progress, including mentions on a status.
CREATE OR REPLACE TRIGGER subspace_issue_activity_inbox
AFTER INSERT ON public.issue_activity FOR EACH ROW
WHEN (NEW.kind NOT IN ('comment.created', 'comment.edited')
  OR coalesce(NEW.data->>'commentKind', 'comment') NOT IN ('update', 'status'))
EXECUTE FUNCTION public.subspace_issue_inbox();
