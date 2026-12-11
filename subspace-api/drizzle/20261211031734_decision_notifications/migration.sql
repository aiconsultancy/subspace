ALTER TABLE "issue_notifications" ADD COLUMN "decision_id" uuid;--> statement-breakpoint
ALTER TABLE "issue_notifications" ALTER COLUMN "issue_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "issue_notifications" ADD CONSTRAINT "issue_notifications_ltcbCX6mUayJ_fkey" FOREIGN KEY ("organisation_id","decision_id") REFERENCES "project_decisions"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_notifications" ADD CONSTRAINT "issue_notifications_target" CHECK ("issue_id" is not null or "decision_id" is not null);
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
  SELECT * INTO decision_row FROM project_decisions
  WHERE organisation_id = NEW.organisation_id AND id = NEW.entity_id::uuid;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  event_action := CASE NEW.action
    WHEN 'decision.answer-changed' THEN 'decision.answerChanged'
    WHEN 'decision.comment-added' THEN 'comment.created'
    WHEN 'decision.comment-edited' THEN 'comment.edited'
    WHEN 'decision.comment-deleted' THEN 'comment.deleted'
  END;
  PERFORM pg_notify('subspace_issues', jsonb_build_object(
    'organisationId', NEW.organisation_id,
    'projectId', decision_row.project_id,
    'decisionId', decision_row.id,
    'identifier', decision_row.identifier,
    'action', event_action,
    'actorType', NEW."actorType"
  )::text);

  IF NEW.action = 'decision.comment-deleted' THEN
    RETURN NEW;
  END IF;
  notice_type := CASE NEW.action
    WHEN 'decision.answer-changed' THEN 'decisionAnswerChanged'
    WHEN 'decision.comment-added' THEN 'decisionCommentAdded'
  END;

  SELECT i.id INTO linked_issue_id
  FROM project_decision_issues links JOIN issues i
    ON i.organisation_id = links.organisation_id AND i.id = links.issue_id
  WHERE links.organisation_id = NEW.organisation_id AND links.decision_id = decision_row.id
    AND i.project_id = decision_row.project_id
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
WHEN (NEW.entity_type = 'Decision' AND NEW.action IN (
  'decision.answer-changed', 'decision.comment-added', 'decision.comment-edited', 'decision.comment-deleted'
))
EXECUTE FUNCTION public.subspace_decision_inbox();
