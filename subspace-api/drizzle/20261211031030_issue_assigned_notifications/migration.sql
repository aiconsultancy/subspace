CREATE OR REPLACE FUNCTION public.subspace_issue_inbox() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  issue_row issues%ROWTYPE;
  comment_id uuid;
  notice_type text;
  actor_name text;
  assigned_user_id uuid;
BEGIN
  IF NEW.kind NOT IN ('issue.created', 'issue.changed', 'issue.state-derived', 'comment.created', 'comment.edited') THEN
    RETURN NEW;
  END IF;

  SELECT * INTO issue_row FROM issues
  WHERE id = NEW.issue_id AND organisation_id = NEW.organisation_id;

  INSERT INTO issue_subscriptions (organisation_id, issue_id, user_id)
  SELECT DISTINCT NEW.organisation_id, NEW.issue_id, u.id
  FROM users u
  WHERE u.organisation_id = NEW.organisation_id AND u.active AND (
    (NEW.kind IN ('issue.created', 'comment.created') AND u.id = NEW.actor_id)
    OR (NEW.kind = 'issue.created' AND u.id = issue_row.assignee_id)
    OR (NEW.kind = 'issue.changed' AND (NEW.data->'fields') ? 'assigneeId' AND u.id = issue_row.assignee_id)
  )
  ON CONFLICT DO NOTHING;

  -- Live creates and edits record the previous assignee when the assignment changes.
  IF NEW.actor_id IS NOT NULL AND NEW.source IN ('rest', 'mcp') AND NEW.data ? 'previousAssigneeId' THEN
    assigned_user_id := issue_row.assignee_id;
  END IF;

  comment_id := (NEW.data->>'commentId')::uuid;
  notice_type := CASE
    WHEN NEW.kind = 'comment.created' THEN 'issueCommentAdded'
    WHEN NEW.kind = 'issue.state-derived' OR NEW.data ? 'previousStateId' OR NEW.source = 'github' THEN 'issueStateChanged'
    ELSE NULL
  END;
  SELECT display_name INTO actor_name FROM users
  WHERE organisation_id = NEW.organisation_id AND id = NEW.actor_id;
  actor_name := coalesce(actor_name, 'GitHub');

  WITH candidates AS (
    SELECT value::uuid AS user_id, true AS mentioned
    FROM jsonb_array_elements_text(coalesce(NEW.data->'mentionUserIds', '[]'::jsonb))
    UNION ALL
    SELECT s.user_id, false
    FROM issue_subscriptions s
    WHERE notice_type IS NOT NULL AND s.organisation_id = NEW.organisation_id
      AND s.issue_id = NEW.issue_id AND s.subscribed
    UNION ALL
    SELECT assigned_user_id, false WHERE assigned_user_id IS NOT NULL
  ), recipients AS (
    SELECT c.user_id, bool_or(c.mentioned) AS mentioned
    FROM candidates c JOIN users u ON u.id = c.user_id AND u.organisation_id = NEW.organisation_id AND u.active
    WHERE c.user_id IS DISTINCT FROM NEW.actor_id
    GROUP BY c.user_id
  )
  INSERT INTO issue_notifications (organisation_id, user_id, issue_id, project_id,
    comment_id, actor_user_id, change_id, type, title, body)
  SELECT NEW.organisation_id, r.user_id, NEW.issue_id, issue_row.project_id, comment_id, NEW.actor_id, NEW.id,
    CASE
      WHEN r.user_id = assigned_user_id THEN 'issueAssigned'
      WHEN r.mentioned THEN 'mentioned'
      ELSE notice_type
    END, issue_row.title,
    actor_name || CASE
      WHEN r.user_id = assigned_user_id THEN ' assigned you an issue.'
      WHEN r.mentioned THEN ' mentioned you.'
      WHEN notice_type = 'issueCommentAdded' THEN ' commented on an issue you follow.'
      ELSE ' changed the state of an issue you follow.'
    END
  FROM recipients r
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
