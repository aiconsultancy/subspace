CREATE TABLE "decision_answer_changes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"from_status" text NOT NULL,
	"from_option_id" text,
	"from_option_label" text,
	"from_answer_notes" text,
	"to_status" text NOT NULL,
	"to_option_id" text,
	"to_option_label" text,
	"to_answer_notes" text,
	"decision_version" integer NOT NULL,
	"reason" text NOT NULL,
	"changed_by_user_id" uuid NOT NULL,
	"changed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "decision_answer_changes_version" UNIQUE("organisation_id","decision_id","decision_version"),
	CONSTRAINT "decision_answer_changes_from_status" CHECK ("from_status" IN ('accepted', 'rejected')),
	CONSTRAINT "decision_answer_changes_to_status" CHECK ("to_status" IN ('proposed', 'accepted', 'rejected'))
);
--> statement-breakpoint
CREATE TABLE "decision_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"decision_id" uuid NOT NULL,
	"parent_comment_id" uuid,
	"author_user_id" uuid NOT NULL,
	"body" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	CONSTRAINT "decision_comments_organisation_id_decision_id_id_unique" UNIQUE("organisation_id","decision_id","id")
);
--> statement-breakpoint
ALTER TABLE "decision_outcomes" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_notifications" ADD COLUMN "decision_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_notifications" ALTER COLUMN "issue_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "decision_comments_page" ON "decision_comments" ("organisation_id","decision_id","parent_comment_id","created_at","id");--> statement-breakpoint
ALTER TABLE "decision_answer_changes" ADD CONSTRAINT "decision_answer_changes_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_answer_changes" ADD CONSTRAINT "decision_answer_changes_kKh0EOpwdRAo_fkey" FOREIGN KEY ("organisation_id","decision_id") REFERENCES "project_decisions"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_answer_changes" ADD CONSTRAINT "decision_answer_changes_46WhgXbFohn5_fkey" FOREIGN KEY ("organisation_id","changed_by_user_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_kVoiCCmtutuO_fkey" FOREIGN KEY ("organisation_id","decision_id","parent_comment_id") REFERENCES "decision_comments"("organisation_id","decision_id","id");--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_P66Zpit1i2SK_fkey" FOREIGN KEY ("organisation_id","decision_id") REFERENCES "project_decisions"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "decision_comments" ADD CONSTRAINT "decision_comments_EnrFzXFyoUJO_fkey" FOREIGN KEY ("organisation_id","author_user_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "issue_notifications" ADD CONSTRAINT "issue_notifications_ltcbCX6mUayJ_fkey" FOREIGN KEY ("organisation_id","decision_id") REFERENCES "project_decisions"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_notifications" ADD CONSTRAINT "issue_notifications_target" CHECK ("issue_id" is not null or "decision_id" is not null);
--> statement-breakpoint
UPDATE decision_outcomes AS o
SET version = COALESCE(
  (SELECT max(r.number) FROM project_decision_revisions r
   WHERE r.organisation_id = o.organisation_id AND r.decision_id = o.decision_id
     AND r.snapshot->>'status' = o.status),
  (SELECT d.version FROM project_decisions d
   WHERE d.organisation_id = o.organisation_id AND d.id = o.decision_id)
);

--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.record_decision_outcome() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'proposed' THEN
    DELETE FROM decision_outcomes
    WHERE organisation_id = NEW.organisation_id AND decision_id = NEW.id
      AND delivered_at IS NULL;
    RETURN NEW;
  END IF;

  INSERT INTO decision_outcomes (
    organisation_id, decision_id, fleet_id, recorded_by_id, recorded_by_rank, status, version
  )
  SELECT NEW.organisation_id, NEW.id, u.agent_fleet_id, u.id, u.agent_rank, NEW.status, NEW.version
  FROM users u
  WHERE u.organisation_id = NEW.organisation_id AND u.id = NEW.recorded_by_id
    AND u.agent_rank IN ('captain', 'rearAdmiral') AND u.agent_fleet_id IS NOT NULL
  ON CONFLICT (organisation_id, decision_id) DO UPDATE SET
    fleet_id = EXCLUDED.fleet_id,
    recorded_by_id = EXCLUDED.recorded_by_id,
    recorded_by_rank = EXCLUDED.recorded_by_rank,
    status = EXCLUDED.status,
    version = EXCLUDED.version,
    created_at = EXCLUDED.created_at,
    delivered_at = NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER record_decision_outcome ON public.project_decisions;
--> statement-breakpoint
CREATE TRIGGER record_decision_outcome
AFTER UPDATE OF status ON public.project_decisions
FOR EACH ROW
WHEN (
  (OLD.status = 'proposed' AND NEW.status IN ('accepted', 'rejected'))
  OR (OLD.status IN ('accepted', 'rejected') AND NEW.status IN ('accepted', 'rejected', 'proposed'))
)
EXECUTE FUNCTION public.record_decision_outcome();
--> statement-breakpoint
-- Decision activity is recorded on the decision's audit row, including when it has no issue.
-- Keep it independent of the issue activity trigger and issue subscription changes.
CREATE FUNCTION public.subspace_decision_inbox() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  decision_row project_decisions%ROWTYPE;
  linked_issue_id uuid;
  notice_type text;
  event_action text;
BEGIN
  event_action := CASE NEW.action
    WHEN 'decisionLogged' THEN 'decision.logged'
    WHEN 'decisionStatusChanged' THEN 'decision.statusChanged'
    WHEN 'decisionUpdated' THEN 'decision.updated'
    WHEN 'decisionSuperseded' THEN 'decision.superseded'
    WHEN 'decision.answer-changed' THEN 'decision.answerChanged'
    WHEN 'decision.comment-added' THEN 'comment.created'
    WHEN 'decision.comment-edited' THEN 'comment.edited'
    WHEN 'decision.comment-deleted' THEN 'comment.deleted'
  END;
  IF event_action IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO decision_row FROM project_decisions
  WHERE organisation_id = NEW.organisation_id AND id = NEW.entity_id::uuid;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  PERFORM pg_notify('subspace_issues', jsonb_build_object(
    'organisationId', NEW.organisation_id,
    'projectId', decision_row.project_id,
    'decisionId', decision_row.id,
    'identifier', decision_row.identifier,
    'action', event_action,
    'actorType', NEW."actorType"
  )::text);

  notice_type := CASE NEW.action
    WHEN 'decision.answer-changed' THEN 'decisionAnswerChanged'
    WHEN 'decision.comment-added' THEN 'decisionCommentAdded'
  END;
  IF notice_type IS NULL AND event_action <> 'comment.edited' THEN
    RETURN NEW;
  END IF;

  SELECT i.id INTO linked_issue_id
  FROM project_decision_issues links JOIN issues i
    ON i.organisation_id = links.organisation_id AND i.id = links.issue_id
  WHERE links.organisation_id = NEW.organisation_id AND links.decision_id = decision_row.id
  ORDER BY CASE WHEN i.id = decision_row.primary_issue_id THEN 0 ELSE 1 END, i.number, i.id
  LIMIT 1;

  WITH candidates AS (
    SELECT value::uuid AS user_id, true AS mentioned
    FROM jsonb_array_elements_text(coalesce(NEW.changes->'mentionUserIds', '[]'::jsonb))
    UNION ALL
    SELECT unnest(ARRAY[decision_row.recorded_by_id, decision_row.made_by_user_id, decision_row.assignee_id]), false
    WHERE notice_type IS NOT NULL
  ), recipients AS (
    SELECT c.user_id, bool_or(c.mentioned) AS mentioned
    FROM candidates c JOIN users u ON u.id = c.user_id AND u.organisation_id = NEW.organisation_id AND u.active
    WHERE c.user_id IS DISTINCT FROM NEW.actor_id
    GROUP BY c.user_id
  )
  INSERT INTO issue_notifications (
    organisation_id, user_id, issue_id, project_id, decision_id, comment_id,
    actor_user_id, change_id, type, title, body
  )
  SELECT NEW.organisation_id, r.user_id, linked_issue_id, decision_row.project_id, decision_row.id,
    (NEW.changes->>'commentId')::uuid, NEW.actor_id, NEW.id,
    CASE WHEN r.mentioned THEN 'mentioned' ELSE notice_type END, decision_row.title,
    NEW.actor_display_name || CASE
      WHEN r.mentioned THEN ' mentioned you.'
      WHEN notice_type = 'decisionAnswerChanged' THEN ' changed a decision answer.'
      ELSE ' commented on a decision.'
    END
  FROM recipients r
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER subspace_decision_activity_inbox
AFTER INSERT ON public.audit_logs FOR EACH ROW
WHEN (NEW.entity_type = 'Decision')
EXECUTE FUNCTION public.subspace_decision_inbox();
