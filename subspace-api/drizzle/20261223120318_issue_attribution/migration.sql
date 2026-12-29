CREATE TABLE "issue_worked_by" (
	"organisation_id" uuid,
	"issue_id" uuid,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "issue_worked_by_pkey" PRIMARY KEY("organisation_id","issue_id","user_id"),
	CONSTRAINT "issue_worked_by_reason" CHECK ("reason" in ('assigned','backfilled'))
);
--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "provenance" jsonb;--> statement-breakpoint
ALTER TABLE "issue_comments" ADD COLUMN "original_created_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "issues" ADD COLUMN "provenance" jsonb;--> statement-breakpoint
ALTER TABLE "issue_worked_by" ADD CONSTRAINT "issue_worked_by_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_worked_by" ADD CONSTRAINT "issue_worked_by_rMJIR4hXgQJ3_fkey" FOREIGN KEY ("organisation_id","issue_id") REFERENCES "issues"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_worked_by" ADD CONSTRAINT "issue_worked_by_k31azgt2hm5D_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
-- Historical comments must not subscribe the importer or alert today's followers.
CREATE OR REPLACE TRIGGER subspace_issue_activity_inbox
AFTER INSERT ON public.issue_activity FOR EACH ROW
WHEN (NEW.kind NOT IN ('comment.created', 'comment.edited')
  OR (coalesce(NEW.data->>'commentKind', 'comment') NOT IN ('update', 'status')
      AND coalesce(NEW.data->>'imported', 'false') <> 'true'))
EXECUTE FUNCTION public.subspace_issue_inbox();
--> statement-breakpoint
-- Older change events identify the departing assignee, not the date they took
-- the issue. Record the first available observation and mark it as a backfill.
INSERT INTO issue_worked_by (organisation_id, issue_id, user_id, created_at, reason)
SELECT observed.organisation_id, observed.issue_id, u.id, min(observed.at_time), 'backfilled'
FROM (
  SELECT organisation_id, issue_id, lower(data->>'previousAssigneeId') AS user_id, created_at AS at_time
  FROM issue_activity WHERE kind = 'issue.changed' AND data->>'previousAssigneeId' IS NOT NULL
  UNION ALL
  SELECT organisation_id, id, cast(assignee_id as text), CURRENT_TIMESTAMP
  FROM issues WHERE assignee_id IS NOT NULL
) observed
JOIN users u ON u.organisation_id = observed.organisation_id AND cast(u.id as text) = observed.user_id
WHERE u.agent_rank IS NOT NULL
GROUP BY observed.organisation_id, observed.issue_id, u.id;
