-- Subspace schema for new installations. Existing installations retain the legacy migration history.
-- PostgreSQL emits trigger functions before their tables. They are validated when called.
SET LOCAL check_function_bodies = off;
--> statement-breakpoint

CREATE FUNCTION public.notify_initiative_access_changed() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  row_value jsonb := CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END;
  tenant_id text := CASE WHEN TG_TABLE_NAME = 'organisations' THEN row_value->>'id'
                         ELSE row_value->>'organisation_id' END;
BEGIN
  PERFORM pg_notify('subspace_issues', jsonb_build_object(
    'organisationId', tenant_id, 'accessChanged', true
  )::text);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.record_decision_outcome() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO decision_outcomes (organisation_id, decision_id, fleet_id, recorded_by_id, recorded_by_rank, status)
  SELECT NEW.organisation_id, NEW.id, u.agent_fleet_id, u.id, u.agent_rank, NEW.status
  FROM users u
  WHERE u.organisation_id = NEW.organisation_id AND u.id = NEW.recorded_by_id
    AND u.active AND u.agent_rank IN ('captain', 'rearAdmiral') AND u.agent_fleet_id IS NOT NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.record_github_pull_request_activity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.github_updated_at IS NOT DISTINCT FROM OLD.github_updated_at
            AND NEW.title IS NOT DISTINCT FROM OLD.title
            AND NEW.state IS NOT DISTINCT FROM OLD.state THEN
            RETURN NEW;
        END IF;
    END IF;
    INSERT INTO github_pull_request_activity (organisation_id, pull_request_id, changed_at, observed_at, title, state)
    VALUES (NEW.organisation_id, NEW.id, NEW.github_updated_at, NEW.last_observed_at, NEW.title, NEW.state)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_agent_username() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.agent_rank IS NOT NULL THEN
    NEW.username := NEW.agent_irc_nick;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_audit_issue_activity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO audit_logs (id, organisation_id, occurred_at, action, "actorType", actor_id,
    actor_display_name, actor_rank, source, entity_type, entity_id, project_id, summary, changes)
  SELECT NEW.id, NEW.organisation_id, NEW.created_at,
    CASE NEW.kind
      WHEN 'issue.created' THEN 'issueCreated'
      WHEN 'issue.changed' THEN CASE WHEN NEW.data ? 'previousStateId' OR NEW.source = 'github'
        THEN 'issueStatusChanged' ELSE 'issueUpdated' END
      WHEN 'issue.state-derived' THEN 'issueStatusChanged'
      WHEN 'issue.archived' THEN 'issueArchived'
      WHEN 'issue.unarchived' THEN 'issueUnarchived'
      WHEN 'issue.moved' THEN 'issueMoved'
      WHEN 'comment.created' THEN 'issueCommentAdded'
      WHEN 'comment.edited' THEN 'issueCommentEdited'
      WHEN 'comment.deleted' THEN 'issueCommentDeleted'
      WHEN 'comment.resolved' THEN 'issueCommentResolutionChanged'
      WHEN 'decision.logged' THEN 'decisionLogged'
      WHEN 'item.created' THEN 'issueTodoAdded'
      WHEN 'item.removed' THEN 'issueTodoDeleted'
      WHEN 'item.edited' THEN 'issueTodoUpdated'
      WHEN 'item.completed' THEN 'issueTodoCompleted'
      WHEN 'item.reopened' THEN 'issueTodoReopened'
      WHEN 'item.moved' THEN 'issueTodosReordered'
      ELSE NEW.kind
    END,
    CASE WHEN NEW.actor_id IS NULL THEN 'integration'
      WHEN u.agent_rank IS NOT NULL THEN 'agent' ELSE 'human' END,
    NEW.actor_id, COALESCE(u.display_name, 'GitHub'), u.agent_rank, NEW.source,
    'Issue', NEW.issue_id::text, i.project_id, NEW.kind, NEW.data
  FROM issues i
  LEFT JOIN users u ON u.id = NEW.actor_id AND u.organisation_id = NEW.organisation_id
  WHERE i.id = NEW.issue_id AND i.organisation_id = NEW.organisation_id;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_clear_assigned_ready_for_agents() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.assignee_id IS NOT NULL AND NEW.ready_for_agents THEN
    NEW.ready_for_agents := false;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_issue_inbox() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  issue_row issues%ROWTYPE;
  comment_id uuid;
  notice_type text;
  actor_name text;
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
  ), recipients AS (
    SELECT c.user_id, bool_or(c.mentioned) AS mentioned
    FROM candidates c JOIN users u ON u.id = c.user_id AND u.organisation_id = NEW.organisation_id AND u.active
    WHERE c.user_id IS DISTINCT FROM NEW.actor_id
    GROUP BY c.user_id
  )
  INSERT INTO issue_notifications (organisation_id, user_id, issue_id, project_id,
    comment_id, actor_user_id, change_id, type, title, body)
  SELECT NEW.organisation_id, r.user_id, NEW.issue_id, issue_row.project_id, comment_id, NEW.actor_id, NEW.id,
    CASE WHEN r.mentioned THEN 'mentioned' ELSE notice_type END, issue_row.title,
    actor_name || CASE
      WHEN r.mentioned THEN ' mentioned you.'
      WHEN notice_type = 'issueCommentAdded' THEN ' commented on an issue you follow.'
      ELSE ' changed the state of an issue you follow.'
    END
  FROM recipients r
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_notify_issue_activity() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
  hint jsonb;
  source_project record;
BEGIN
  SELECT jsonb_build_object(
      'organisationId', NEW.organisation_id,
      'projectId', i.project_id,
      'projectKey', p.key,
      'issueId', i.id,
      'identifier', i.identifier,
      'parentIdentifier', parent.identifier,
      'version', i.version,
      'auditId', NEW.id,
      'action', CASE NEW.kind
        WHEN 'issue.created' THEN 'issueCreated'
        WHEN 'issue.changed' THEN 'issueUpdated'
        WHEN 'issue.state-derived' THEN 'issueUpdated'
        WHEN 'issue.archived' THEN 'issueArchived'
        WHEN 'issue.unarchived' THEN 'issueUnarchived'
        WHEN 'issue.moved' THEN 'issueMoved'
        WHEN 'comment.created' THEN 'commentCreated'
        WHEN 'decision.logged' THEN 'decisionLogged'
        WHEN 'item.created' THEN 'issueTodoCreated'
        WHEN 'item.removed' THEN 'issueTodoDeleted'
        WHEN 'item.moved' THEN 'issueTodosReordered'
        WHEN 'item.edited' THEN 'issueTodoUpdated'
        WHEN 'item.completed' THEN 'issueTodoCompleted'
        WHEN 'item.reopened' THEN 'issueTodoReopened'
        WHEN 'comment.edited' THEN 'commentEdited'
        WHEN 'comment.deleted' THEN 'commentDeleted'
        WHEN 'comment.resolved' THEN 'commentResolutionChanged'
        WHEN 'pull-request.linked' THEN 'pullRequestLinked'
        WHEN 'pull-request.updated' THEN 'pullRequestUpdated'
        WHEN 'pull-request.unlinked' THEN 'pullRequestUpdated'
        ELSE 'issueUpdated'
      END,
      'actorType', CASE WHEN NEW.actor_id IS NULL THEN 'integration'
        WHEN u.agent_rank IS NOT NULL THEN 'agent' ELSE 'human' END,
      'occurredAt', NEW.created_at
    )
    INTO hint
  FROM issues i
  JOIN projects p ON p.id = i.project_id AND p.organisation_id = i.organisation_id
  LEFT JOIN users u ON u.id = NEW.actor_id AND u.organisation_id = NEW.organisation_id
  LEFT JOIN issues parent ON parent.id = i.parent_id AND parent.organisation_id = i.organisation_id
  WHERE i.id = NEW.issue_id AND i.organisation_id = NEW.organisation_id;
  IF hint IS NOT NULL THEN
    PERFORM pg_notify('subspace_issues', hint::text);
  END IF;
  IF NEW.kind = 'issue.moved' AND NEW.data ? 'sourceProjectId' THEN
    SELECT p.id, p.key INTO source_project FROM projects p
    WHERE p.id = (NEW.data->>'sourceProjectId')::uuid AND p.organisation_id = NEW.organisation_id;
    IF FOUND THEN
      PERFORM pg_notify('subspace_issues', (hint || jsonb_build_object(
        'projectId', source_project.id, 'projectKey', source_project.key
      ))::text);
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_project_catalogue_repositories() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO initiative_repositories (organisation_id, initiative_id, repository)
  SELECT NEW.organisation_id, NEW.initiative_id, repository
  FROM project_repositories
  WHERE organisation_id = NEW.organisation_id AND project_id = NEW.id
  ON CONFLICT (organisation_id, initiative_id, repository) DO NOTHING;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_retire_username() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  INSERT INTO "retired_usernames" ("organisation_id", "name", "user_id")
  VALUES (OLD.organisation_id, lower(OLD.username COLLATE "C"), OLD.id)
  ON CONFLICT ("organisation_id", "name") DO NOTHING;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_retired_username_guard() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF pg_trigger_depth() = 1
     AND coalesce(current_setting('subspace.release_username', true), '') <> 'on' THEN
    RAISE EXCEPTION 'A retired username is released only by the username command.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION public.subspace_username_not_retired() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF NEW.username IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF lower(OLD.username COLLATE "C") IS NOT DISTINCT FROM lower(NEW.username COLLATE "C") THEN
      RETURN NEW;
    END IF;
  END IF;
  IF EXISTS (
    SELECT 1 FROM "retired_usernames"
    WHERE "organisation_id" = NEW.organisation_id
      AND "name" = lower(NEW.username COLLATE "C")
      AND "user_id" <> NEW.id
  ) THEN
    RAISE EXCEPTION 'The username % has been retired in this organisation.', NEW.username
      USING ERRCODE = 'unique_violation', CONSTRAINT = 'retired_usernames_pkey';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TABLE public.agent_credentials (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    user_id uuid NOT NULL,
    fingerprint text NOT NULL,
    algorithm text NOT NULL,
    certificate text NOT NULL,
    public_key text NOT NULL,
    scopes text[] NOT NULL,
    label text,
    created_by_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    last_used_at timestamp with time zone,
    revoked_at timestamp with time zone,
    revoked_by_id uuid,
    enrolment_token_id uuid,
    pairing_invite_id uuid,
    CONSTRAINT agent_credentials_algorithm CHECK ((algorithm = ANY (ARRAY['EdDSA'::text, 'ES256'::text]))),
    CONSTRAINT agent_credentials_fingerprint_hex CHECK ((fingerprint ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT agent_credentials_scopes CHECK ((((cardinality(scopes) >= 1) AND (cardinality(scopes) <= 2)) AND (scopes <@ ARRAY['api'::text, 'irc'::text])))
);
--> statement-breakpoint
CREATE TABLE public.agent_token_ids (
    credential_id uuid NOT NULL,
    jti text NOT NULL,
    expires_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.audit_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    occurred_at timestamp with time zone DEFAULT now() NOT NULL,
    action text NOT NULL,
    "actorType" text NOT NULL,
    actor_id uuid,
    actor_display_name text,
    actor_rank text,
    source text NOT NULL,
    entity_type text NOT NULL,
    entity_id text,
    project_id uuid,
    summary text NOT NULL,
    changes jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.decision_outcomes (
    organisation_id uuid NOT NULL,
    decision_id uuid NOT NULL,
    fleet_id uuid NOT NULL,
    recorded_by_id uuid NOT NULL,
    recorded_by_rank text NOT NULL,
    status text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    delivered_at timestamp with time zone,
    CONSTRAINT decision_outcomes_recorder_rank CHECK ((recorded_by_rank = ANY (ARRAY['captain'::text, 'rearAdmiral'::text]))),
    CONSTRAINT decision_outcomes_status CHECK ((status = ANY (ARRAY['accepted'::text, 'rejected'::text])))
);
--> statement-breakpoint
CREATE TABLE public.enrolment_tokens (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    fleet_id uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    max_uses integer NOT NULL,
    uses integer DEFAULT 0 NOT NULL,
    created_by_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    revoked_at timestamp with time zone,
    revoked_by_id uuid,
    CONSTRAINT enrolment_tokens_hash CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text)),
    CONSTRAINT enrolment_tokens_uses CHECK ((((max_uses >= 1) AND (max_uses <= 100)) AND ((uses >= 0) AND (uses <= max_uses))))
);
--> statement-breakpoint
CREATE TABLE public.fleet_activity (
    organisation_id uuid NOT NULL,
    fleet_id uuid NOT NULL,
    id uuid NOT NULL,
    actor_id uuid NOT NULL,
    actor_name text NOT NULL,
    kind text NOT NULL,
    outcome text NOT NULL,
    subject text,
    summary text NOT NULL,
    occurred_at_ms bigint NOT NULL,
    CONSTRAINT fleet_activity_outcome CHECK ((outcome = ANY (ARRAY['ready'::text, 'waiting'::text, 'failed'::text, 'info'::text])))
);
--> statement-breakpoint
CREATE TABLE public.fleets (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    irc_host text,
    irc_port integer,
    irc_tls boolean,
    irc_websocket_url text,
    rear_admiral_name text,
    captain_names jsonb,
    vm_host text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    starbase_channel text,
    command_channel text,
    fleet_api_url text,
    agents_view_url text,
    CONSTRAINT fleets_irc_port CHECK (((irc_port >= 1) AND (irc_port <= 65535)))
);
--> statement-breakpoint
CREATE TABLE public.github_deployment_statuses (
    organisation_id uuid NOT NULL,
    repository text NOT NULL,
    deployment_id bigint NOT NULL,
    status_id bigint NOT NULL,
    sha text NOT NULL,
    environment text NOT NULL,
    state text NOT NULL,
    occurred_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.github_poll_checkpoints (
    organisation_id uuid NOT NULL,
    repository text NOT NULL,
    observed_through timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.github_pull_request_activity (
    organisation_id uuid NOT NULL,
    pull_request_id uuid NOT NULL,
    changed_at timestamp with time zone NOT NULL,
    observed_at timestamp with time zone NOT NULL,
    title text,
    state text
);
--> statement-breakpoint
CREATE TABLE public.github_pull_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    repository text NOT NULL,
    number integer NOT NULL,
    title text NOT NULL,
    author_login text,
    state text NOT NULL,
    is_draft boolean NOT NULL,
    head_branch text NOT NULL,
    base_branch text NOT NULL,
    merged_at timestamp with time zone,
    closed_at timestamp with time zone,
    github_updated_at timestamp with time zone NOT NULL,
    last_observed_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.initiative_daily_updates (
    organisation_id uuid NOT NULL,
    initiative_id uuid NOT NULL,
    report_date date NOT NULL,
    author_id uuid NOT NULL,
    body text NOT NULL,
    published_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.initiative_fleets (
    organisation_id uuid NOT NULL,
    initiative_id uuid NOT NULL,
    fleet_id uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.initiative_memberships (
    organisation_id uuid NOT NULL,
    initiative_id uuid NOT NULL,
    user_id uuid NOT NULL,
    role text DEFAULT 'contributor'::text NOT NULL,
    CONSTRAINT initiative_memberships_role CHECK ((role = ANY (ARRAY['viewer'::text, 'contributor'::text])))
);
--> statement-breakpoint
CREATE TABLE public.initiative_repositories (
    organisation_id uuid NOT NULL,
    initiative_id uuid NOT NULL,
    repository text NOT NULL,
    fleet_checkout_enabled boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.initiative_stakeholders (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    initiative_id uuid NOT NULL,
    name text NOT NULL,
    role text NOT NULL,
    slack_handle text,
    teams_handle text,
    user_id uuid,
    CONSTRAINT stakeholder_contact CHECK (((slack_handle IS NOT NULL) OR (teams_handle IS NOT NULL)))
);
--> statement-breakpoint
CREATE TABLE public.initiatives (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    name text NOT NULL,
    channels text DEFAULT ''::text NOT NULL,
    description text,
    owner_id uuid NOT NULL,
    parent_id uuid,
    fleet_id uuid,
    version integer DEFAULT 1 NOT NULL,
    status text DEFAULT 'planned'::text NOT NULL,
    target_date date,
    archived boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT initiatives_status CHECK ((status = ANY (ARRAY['planned'::text, 'active'::text, 'completed'::text, 'canceled'::text]))),
    CONSTRAINT initiatives_version CHECK ((version > 0))
);
--> statement-breakpoint
CREATE TABLE public.issue_activity (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    actor_id uuid,
    kind text NOT NULL,
    data jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source text DEFAULT 'rest'::text NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_comments (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    parent_comment_id uuid,
    author_id uuid NOT NULL,
    body text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    edited_at timestamp with time zone,
    deleted_at timestamp with time zone,
    resolved_at timestamp with time zone,
    resolved_by_id uuid,
    relayed_crew jsonb
);
--> statement-breakpoint
CREATE TABLE public.issue_cycle_results (
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    cycle_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    state_type text NOT NULL,
    state_name text NOT NULL,
    points double precision,
    outcome text NOT NULL,
    joined_after_start boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_cycles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    number integer NOT NULL,
    state text NOT NULL,
    start_date date NOT NULL,
    end_date date NOT NULL,
    finished_at timestamp with time zone,
    finished_early boolean DEFAULT false NOT NULL,
    carried_to_number integer
);
--> statement-breakpoint
CREATE TABLE public.issue_document_revisions (
    organisation_id uuid NOT NULL,
    document_id uuid NOT NULL,
    number integer NOT NULL,
    title text NOT NULL,
    content text NOT NULL,
    note text,
    author_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    original_project_id uuid NOT NULL,
    reference text NOT NULL,
    type text NOT NULL,
    subtype text,
    author_id uuid NOT NULL,
    current_revision integer DEFAULT 1 NOT NULL,
    archived_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    document_type_id uuid
);
--> statement-breakpoint
CREATE TABLE public.issue_identifier_aliases (
    organisation_id uuid NOT NULL,
    identifier text NOT NULL,
    issue_id uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_labels (
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    label_id uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_notifications (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    user_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    project_id uuid NOT NULL,
    comment_id uuid,
    actor_user_id uuid,
    change_id uuid NOT NULL,
    type text NOT NULL,
    title text NOT NULL,
    body text NOT NULL,
    read_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_pull_request_links (
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    pull_request_id uuid NOT NULL,
    kind text NOT NULL,
    sources jsonb NOT NULL,
    active boolean DEFAULT true NOT NULL,
    completion text DEFAULT 'none'::text NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_relations (
    organisation_id uuid NOT NULL,
    source_id uuid NOT NULL,
    target_id uuid NOT NULL,
    kind text NOT NULL,
    CONSTRAINT issue_relations_distinct CHECK ((source_id <> target_id))
);
--> statement-breakpoint
CREATE TABLE public.issue_reviews (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    kind text NOT NULL,
    model text NOT NULL,
    reasoning text,
    verdict text NOT NULL,
    subject text,
    revision text,
    document_id uuid,
    document_revision integer,
    notes text,
    recorded_by_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT review_document_revision CHECK (((document_id IS NULL) = (document_revision IS NULL)))
);
--> statement-breakpoint
CREATE TABLE public.issue_subscriptions (
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    user_id uuid NOT NULL,
    subscribed boolean DEFAULT true NOT NULL,
    explicit_choice boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_todos (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    issue_id uuid NOT NULL,
    text text NOT NULL,
    "position" integer NOT NULL,
    done_at timestamp with time zone,
    done_by_id uuid,
    created_by_id uuid NOT NULL,
    updated_by_id uuid,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issue_views (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    name text NOT NULL,
    visibility text NOT NULL,
    definition jsonb NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.issues (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    number integer NOT NULL,
    identifier text NOT NULL,
    type text DEFAULT 'issue'::text NOT NULL,
    title text NOT NULL,
    summary text NOT NULL,
    description text,
    state_id uuid NOT NULL,
    assignee_id uuid,
    owner_id uuid,
    created_by_id uuid NOT NULL,
    parent_id uuid,
    milestone_id uuid,
    cycle_id uuid,
    priority integer DEFAULT 0 NOT NULL,
    estimate double precision,
    due_date date,
    version integer DEFAULT 1 NOT NULL,
    archived_at timestamp with time zone,
    started_at timestamp with time zone,
    completed_at timestamp with time zone,
    canceled_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    last_activity_at timestamp with time zone DEFAULT now() NOT NULL,
    archived_by_id uuid,
    cycle_joined_at timestamp with time zone,
    relayed_crew jsonb,
    ready_for_agents boolean DEFAULT false NOT NULL,
    idempotency_key text,
    CONSTRAINT issue_priority CHECK (((priority >= 0) AND (priority <= 4)))
);
--> statement-breakpoint
CREATE TABLE public.labels (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    name text NOT NULL,
    color text NOT NULL,
    state text DEFAULT 'active'::text NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.member_activity (
    organisation_id uuid NOT NULL,
    user_id uuid NOT NULL,
    last_active_at timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.member_identities (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    user_id uuid NOT NULL,
    provider text NOT NULL,
    external_organisation text NOT NULL,
    subject text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT member_identities_provider CHECK ((provider = ANY (ARRAY['workos'::text, 'entra'::text])))
);
--> statement-breakpoint
CREATE TABLE public.organisations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider text NOT NULL,
    external_id text NOT NULL,
    initiative_access_mode text DEFAULT 'organisation'::text NOT NULL,
    CONSTRAINT organisations_initiative_access_mode CHECK ((initiative_access_mode = ANY (ARRAY['organisation'::text, 'scoped'::text])))
);
--> statement-breakpoint
CREATE TABLE public.pairing_invites (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    user_id uuid NOT NULL,
    token_hash text NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    created_by_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    redeemed_at timestamp with time zone,
    revoked_at timestamp with time zone,
    created_by_credential_id uuid,
    issuer_authority text,
    headscale_coordinator text,
    headscale_key_id text,
    headscale_removed_at timestamp with time zone,
    headscale_operator boolean DEFAULT false NOT NULL,
    CONSTRAINT pairing_invites_hash CHECK ((token_hash ~ '^[0-9a-f]{64}$'::text))
);
--> statement-breakpoint
CREATE TABLE public.project_decision_issues (
    organisation_id uuid NOT NULL,
    decision_id uuid NOT NULL,
    issue_id uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_decision_revisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    decision_id uuid NOT NULL,
    number integer NOT NULL,
    snapshot jsonb NOT NULL,
    saved_at timestamp with time zone DEFAULT now() NOT NULL,
    saved_by jsonb NOT NULL,
    changed_fields jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_decisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    recorded_by_id uuid NOT NULL,
    title text NOT NULL,
    decided_on date NOT NULL,
    status text DEFAULT 'proposed'::text NOT NULL,
    decision text NOT NULL,
    context text DEFAULT ''::text NOT NULL,
    why text DEFAULT ''::text NOT NULL,
    implications text DEFAULT ''::text NOT NULL,
    alternatives text DEFAULT ''::text NOT NULL,
    tags jsonb DEFAULT '[]'::jsonb NOT NULL,
    evidence_kind text,
    evidence_reference text,
    evidence_excerpt text,
    accepted_at timestamp with time zone,
    accepted_by_user_id uuid,
    rejected_at timestamp with time zone,
    rejected_by_user_id uuid,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    supersedes_id uuid,
    superseded_by_id uuid,
    made_by_type text NOT NULL,
    made_by_user_id uuid,
    made_by_agent_name text,
    made_by_agent_rank text,
    made_by_agent_model text,
    identifier text NOT NULL,
    choices jsonb,
    selected_option_id text,
    chat_expires_at timestamp with time zone,
    chat_answer_source jsonb,
    answer_notes text,
    assignee_id uuid,
    primary_issue_id uuid,
    human_response_required boolean DEFAULT false NOT NULL,
    withdrawal_reason text,
    withdrawn_at timestamp with time zone,
    withdrawn_by_user_id uuid,
    approval_progress jsonb
);
--> statement-breakpoint
CREATE TABLE public.project_document_counters (
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    number integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_document_references (
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    document_id uuid NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_document_revisions (
    organisation_id uuid NOT NULL,
    document_id uuid NOT NULL,
    number integer NOT NULL,
    title text NOT NULL,
    content text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_document_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    name text NOT NULL,
    is_active boolean DEFAULT true NOT NULL,
    version integer DEFAULT 1 NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_documents (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    type_id uuid,
    author_id uuid NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    revision_number integer DEFAULT 1 NOT NULL,
    archived_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source_project_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_milestones (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    name text NOT NULL,
    description text,
    target_date date,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sort_order integer DEFAULT 0 NOT NULL,
    completed_at timestamp with time zone,
    completed_by_id uuid,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_repositories (
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    repository text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fleet_checkout_enabled boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_review_requirements (
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    kinds jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.project_updates (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    author_id uuid NOT NULL,
    body text NOT NULL,
    health text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    edited_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.projects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    key text NOT NULL,
    name text NOT NULL,
    description text,
    lead_id uuid NOT NULL,
    created_by_user_id uuid NOT NULL,
    status text DEFAULT 'backlog'::text NOT NULL,
    priority integer DEFAULT 0 NOT NULL,
    start_date date,
    target_date date,
    initiative_id uuid,
    default_state_id uuid NOT NULL,
    archived_at timestamp with time zone,
    archived_by_user_id uuid,
    version integer DEFAULT 1 NOT NULL,
    next_issue_number integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    health text,
    estimate_scale text DEFAULT 'notUsed'::text NOT NULL,
    last_cycle_number integer DEFAULT 0 NOT NULL,
    cycle_settings jsonb DEFAULT '{"enabled": false, "startDay": "monday", "carryOver": true, "cyclesAhead": 2, "lengthWeeks": 2}'::jsonb NOT NULL,
    next_decision_number integer DEFAULT 1 NOT NULL,
    require_frontend_design_approval boolean DEFAULT false NOT NULL,
    required_human_approval_types jsonb DEFAULT '[]'::jsonb NOT NULL,
    human_approval_approvers jsonb DEFAULT '{}'::jsonb NOT NULL,
    human_approval_rules jsonb DEFAULT '{}'::jsonb NOT NULL
);
--> statement-breakpoint
CREATE TABLE public.retired_usernames (
    organisation_id uuid NOT NULL,
    name text NOT NULL,
    user_id uuid NOT NULL,
    retired_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT retired_usernames_canonical CHECK ((name = lower((name COLLATE "C"))))
);
--> statement-breakpoint
CREATE TABLE public.ships (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    fleet_id uuid NOT NULL,
    name text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    channel text
);
--> statement-breakpoint
CREATE TABLE public.uploads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    issue_id uuid,
    client_id uuid,
    uploaded_by_id uuid NOT NULL,
    kind text NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    file_name text NOT NULL,
    content_type text NOT NULL,
    size_bytes integer NOT NULL,
    sha256 text NOT NULL,
    expires_at timestamp with time zone,
    purged_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source_issue_id uuid,
    chat_source_verified boolean DEFAULT false NOT NULL,
    CONSTRAINT upload_ownership CHECK ((((kind = 'chat'::text) AND (issue_id IS NULL) AND (client_id IS NOT NULL) AND (expires_at IS NOT NULL)) OR ((kind = ANY (ARRAY['image'::text, 'file'::text])) AND (issue_id IS NOT NULL) AND (client_id IS NULL) AND (expires_at IS NULL)))),
    CONSTRAINT upload_size CHECK (((size_bytes >= 1) AND (size_bytes <= 25000000)))
);
--> statement-breakpoint
CREATE TABLE public.users (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    subject text NOT NULL,
    email text,
    display_name text NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    active boolean DEFAULT true NOT NULL,
    agent_rank text,
    agent_fleet text,
    agent_ship text,
    agent_model text,
    registered_by_id uuid,
    deactivated_by_id uuid,
    deactivated_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    agent_fleet_id uuid,
    agent_ship_id uuid,
    agent_irc_nick text,
    username text,
    token_role text,
    CONSTRAINT agent_members CHECK (((agent_rank IS NULL) OR ((role = 'member'::text) AND (agent_rank = ANY (ARRAY['rearAdmiral'::text, 'captain'::text, 'crew'::text])) AND (agent_fleet IS NOT NULL) AND (agent_model IS NOT NULL) AND (registered_by_id IS NOT NULL)))),
    CONSTRAINT agent_ship_requires_fleet CHECK (((agent_ship_id IS NULL) OR (agent_fleet_id IS NOT NULL))),
    CONSTRAINT users_role CHECK ((role = ANY (ARRAY['admin'::text, 'member'::text]))),
    CONSTRAINT users_token_role CHECK (((token_role IS NULL) OR ((token_role = ANY (ARRAY['admin'::text, 'member'::text])) AND (agent_rank IS NULL))))
);
--> statement-breakpoint
CREATE TABLE public.workflow_states (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    organisation_id uuid NOT NULL,
    project_id uuid NOT NULL,
    name text NOT NULL,
    type text NOT NULL,
    "position" integer NOT NULL,
    is_default boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT agent_credentials_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT agent_credentials_scope_id UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.agent_token_ids
    ADD CONSTRAINT agent_token_ids_pkey PRIMARY KEY (credential_id, jti);
--> statement-breakpoint
ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT decision_outcomes_pkey PRIMARY KEY (organisation_id, decision_id);
--> statement-breakpoint
ALTER TABLE ONLY public.enrolment_tokens
    ADD CONSTRAINT enrolment_tokens_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.enrolment_tokens
    ADD CONSTRAINT enrolment_tokens_scope_id UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.fleet_activity
    ADD CONSTRAINT fleet_activity_pkey PRIMARY KEY (organisation_id, fleet_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.fleets
    ADD CONSTRAINT fleets_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.fleets
    ADD CONSTRAINT fleets_organisation_slug UNIQUE (organisation_id, slug);
--> statement-breakpoint
ALTER TABLE ONLY public.fleets
    ADD CONSTRAINT fleets_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.github_deployment_statuses
    ADD CONSTRAINT github_deployment_statuses_pkey PRIMARY KEY (organisation_id, repository, deployment_id, status_id);
--> statement-breakpoint
ALTER TABLE ONLY public.github_poll_checkpoints
    ADD CONSTRAINT github_poll_checkpoints_pkey PRIMARY KEY (organisation_id, repository);
--> statement-breakpoint
ALTER TABLE ONLY public.github_pull_request_activity
    ADD CONSTRAINT github_pull_request_activity_pkey PRIMARY KEY (organisation_id, pull_request_id, changed_at, observed_at);
--> statement-breakpoint
ALTER TABLE ONLY public.github_pull_requests
    ADD CONSTRAINT github_pull_requests_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.github_pull_requests
    ADD CONSTRAINT github_pull_requests_organisation_id_repository_number_unique UNIQUE (organisation_id, repository, number);
--> statement-breakpoint
ALTER TABLE ONLY public.github_pull_requests
    ADD CONSTRAINT github_pull_requests_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_daily_updates
    ADD CONSTRAINT initiative_daily_updates_pkey PRIMARY KEY (organisation_id, initiative_id, report_date);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_fleets
    ADD CONSTRAINT initiative_fleets_pkey PRIMARY KEY (organisation_id, initiative_id, fleet_id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_memberships
    ADD CONSTRAINT initiative_memberships_pkey PRIMARY KEY (organisation_id, initiative_id, user_id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_repositories
    ADD CONSTRAINT initiative_repositories_pkey PRIMARY KEY (organisation_id, initiative_id, repository);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_stakeholders
    ADD CONSTRAINT initiative_stakeholders_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiatives
    ADD CONSTRAINT initiatives_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiatives
    ADD CONSTRAINT initiatives_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_activity
    ADD CONSTRAINT issue_activity_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_comments
    ADD CONSTRAINT issue_comments_organisation_id_issue_id_id_unique UNIQUE (organisation_id, issue_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_comments
    ADD CONSTRAINT issue_comments_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycle_results
    ADD CONSTRAINT issue_cycle_results_pkey PRIMARY KEY (organisation_id, cycle_id, issue_id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycles
    ADD CONSTRAINT issue_cycles_organisation_id_project_id_id_unique UNIQUE (organisation_id, project_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycles
    ADD CONSTRAINT issue_cycles_organisation_id_project_id_number_unique UNIQUE (organisation_id, project_id, number);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycles
    ADD CONSTRAINT issue_cycles_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_document_revisions
    ADD CONSTRAINT issue_document_revisions_pkey PRIMARY KEY (organisation_id, document_id, number);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT issue_documents_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT issue_documents_organisation_id_reference_unique UNIQUE (organisation_id, reference);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT issue_documents_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_identifier_aliases
    ADD CONSTRAINT issue_identifier_aliases_pkey PRIMARY KEY (organisation_id, identifier);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_labels
    ADD CONSTRAINT issue_labels_pkey PRIMARY KEY (organisation_id, issue_id, label_id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_notifications
    ADD CONSTRAINT issue_notifications_organisation_id_user_id_change_id_unique UNIQUE (organisation_id, user_id, change_id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_notifications
    ADD CONSTRAINT issue_notifications_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_pull_request_links
    ADD CONSTRAINT issue_pull_request_links_pkey PRIMARY KEY (organisation_id, issue_id, pull_request_id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_relations
    ADD CONSTRAINT issue_relations_pkey PRIMARY KEY (organisation_id, kind, source_id, target_id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_reviews
    ADD CONSTRAINT issue_reviews_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_subscriptions
    ADD CONSTRAINT issue_subscriptions_pkey PRIMARY KEY (organisation_id, issue_id, user_id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_todos
    ADD CONSTRAINT issue_todos_organisation_id_issue_id_position_unique UNIQUE (organisation_id, issue_id, "position");
--> statement-breakpoint
ALTER TABLE ONLY public.issue_todos
    ADD CONSTRAINT issue_todos_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_views
    ADD CONSTRAINT issue_views_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT issues_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT issues_organisation_id_identifier_unique UNIQUE (organisation_id, identifier);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT issues_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.labels
    ADD CONSTRAINT labels_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.labels
    ADD CONSTRAINT labels_organisation_id_name_unique UNIQUE (organisation_id, name);
--> statement-breakpoint
ALTER TABLE ONLY public.labels
    ADD CONSTRAINT labels_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.member_activity
    ADD CONSTRAINT member_activity_pkey PRIMARY KEY (organisation_id, user_id);
--> statement-breakpoint
ALTER TABLE ONLY public.member_identities
    ADD CONSTRAINT member_identities_account UNIQUE (provider, external_organisation, subject);
--> statement-breakpoint
ALTER TABLE ONLY public.member_identities
    ADD CONSTRAINT member_identities_one_per_provider UNIQUE (organisation_id, user_id, provider);
--> statement-breakpoint
ALTER TABLE ONLY public.member_identities
    ADD CONSTRAINT member_identities_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.member_identities
    ADD CONSTRAINT member_identities_scope_id UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.organisations
    ADD CONSTRAINT organisations_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.organisations
    ADD CONSTRAINT organisations_provider_external_id_unique UNIQUE (provider, external_id);
--> statement-breakpoint
ALTER TABLE ONLY public.pairing_invites
    ADD CONSTRAINT pairing_invites_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.pairing_invites
    ADD CONSTRAINT pairing_invites_scope_id UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_issues
    ADD CONSTRAINT project_decision_issues_pkey PRIMARY KEY (organisation_id, decision_id, issue_id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_revisions
    ADD CONSTRAINT project_decision_revisions_organisation_id_decision_id_number_u UNIQUE (organisation_id, decision_id, number);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_revisions
    ADD CONSTRAINT project_decision_revisions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT project_decisions_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT project_decisions_organisation_id_identifier_unique UNIQUE (organisation_id, identifier);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT project_decisions_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_counters
    ADD CONSTRAINT project_document_counters_pkey PRIMARY KEY (organisation_id, project_id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_references
    ADD CONSTRAINT project_document_references_pkey PRIMARY KEY (organisation_id, project_id, document_id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_revisions
    ADD CONSTRAINT project_document_revisions_pkey PRIMARY KEY (organisation_id, document_id, number);
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_types
    ADD CONSTRAINT project_document_types_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_types
    ADD CONSTRAINT project_document_types_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_documents
    ADD CONSTRAINT project_documents_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_documents
    ADD CONSTRAINT project_documents_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_milestones
    ADD CONSTRAINT project_milestones_organisation_id_project_id_id_unique UNIQUE (organisation_id, project_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_milestones
    ADD CONSTRAINT project_milestones_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_repositories
    ADD CONSTRAINT project_repositories_pkey PRIMARY KEY (organisation_id, project_id, repository);
--> statement-breakpoint
ALTER TABLE ONLY public.project_review_requirements
    ADD CONSTRAINT project_review_requirements_pkey PRIMARY KEY (organisation_id, project_id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_updates
    ADD CONSTRAINT project_updates_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_organisation_id_key_unique UNIQUE (organisation_id, key);
--> statement-breakpoint
ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.retired_usernames
    ADD CONSTRAINT retired_usernames_pkey PRIMARY KEY (organisation_id, name);
--> statement-breakpoint
ALTER TABLE ONLY public.ships
    ADD CONSTRAINT ships_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.ships
    ADD CONSTRAINT ships_scope_id UNIQUE (organisation_id, fleet_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_organisation_id_client_id_unique UNIQUE (organisation_id, client_id);
--> statement-breakpoint
ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_organisation_id_id_unique UNIQUE (organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_organisation_id_subject_unique UNIQUE (organisation_id, subject);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);
--> statement-breakpoint
ALTER TABLE ONLY public.workflow_states
    ADD CONSTRAINT workflow_states_organisation_id_project_id_id_unique UNIQUE (organisation_id, project_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.workflow_states
    ADD CONSTRAINT workflow_states_organisation_id_project_id_type_position_unique UNIQUE (organisation_id, project_id, type, "position");
--> statement-breakpoint
ALTER TABLE ONLY public.workflow_states
    ADD CONSTRAINT workflow_states_pkey PRIMARY KEY (id);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_credentials_active_fingerprint ON public.agent_credentials USING btree (fingerprint) WHERE (revoked_at IS NULL);
--> statement-breakpoint
CREATE INDEX agent_credentials_agent ON public.agent_credentials USING btree (organisation_id, user_id);
--> statement-breakpoint
CREATE INDEX agent_credentials_fingerprint ON public.agent_credentials USING btree (organisation_id, fingerprint);
--> statement-breakpoint
CREATE UNIQUE INDEX agent_credentials_pairing_invite ON public.agent_credentials USING btree (pairing_invite_id);
--> statement-breakpoint
CREATE INDEX agent_token_ids_expiry ON public.agent_token_ids USING btree (expires_at);
--> statement-breakpoint
CREATE INDEX audit_logs_organisation_id_occurred_at_id_index ON public.audit_logs USING btree (organisation_id, occurred_at, id);
--> statement-breakpoint
CREATE INDEX decision_outcomes_pending ON public.decision_outcomes USING btree (organisation_id, fleet_id, created_at, decision_id) WHERE (delivered_at IS NULL);
--> statement-breakpoint
CREATE INDEX enrolment_tokens_fleet ON public.enrolment_tokens USING btree (organisation_id, fleet_id);
--> statement-breakpoint
CREATE INDEX fleet_activity_timeline ON public.fleet_activity USING btree (organisation_id, fleet_id, occurred_at_ms, id);
--> statement-breakpoint
CREATE INDEX github_deployment_statuses_organisation_id_repository_occurred_ ON public.github_deployment_statuses USING btree (organisation_id, repository, occurred_at);
--> statement-breakpoint
CREATE INDEX github_pull_request_activity_organisation_id_observed_at_index ON public.github_pull_request_activity USING btree (organisation_id, observed_at);
--> statement-breakpoint
CREATE INDEX initiative_fleets_organisation_id_fleet_id_index ON public.initiative_fleets USING btree (organisation_id, fleet_id);
--> statement-breakpoint
CREATE INDEX initiative_memberships_organisation_id_user_id_index ON public.initiative_memberships USING btree (organisation_id, user_id);
--> statement-breakpoint
CREATE INDEX initiative_stakeholders_organisation_id_initiative_id_index ON public.initiative_stakeholders USING btree (organisation_id, initiative_id);
--> statement-breakpoint
CREATE INDEX issue_activity_organisation_id_issue_id_created_at_index ON public.issue_activity USING btree (organisation_id, issue_id, created_at);
--> statement-breakpoint
CREATE INDEX issue_documents_organisation_id_issue_id_index ON public.issue_documents USING btree (organisation_id, issue_id);
--> statement-breakpoint
CREATE INDEX issue_notifications_organisation_id_user_id_created_at_id_index ON public.issue_notifications USING btree (organisation_id, user_id, created_at, id);
--> statement-breakpoint
CREATE INDEX issue_pull_request_links_organisation_id_pull_request_id_index ON public.issue_pull_request_links USING btree (organisation_id, pull_request_id);
--> statement-breakpoint
CREATE INDEX issue_relations_organisation_id_target_id_index ON public.issue_relations USING btree (organisation_id, target_id);
--> statement-breakpoint
CREATE INDEX issue_reviews_organisation_id_issue_id_created_at_index ON public.issue_reviews USING btree (organisation_id, issue_id, created_at);
--> statement-breakpoint
CREATE INDEX issue_views_organisation_id_visibility_index ON public.issue_views USING btree (organisation_id, visibility);
--> statement-breakpoint
CREATE UNIQUE INDEX issue_views_owner_name ON public.issue_views USING btree (organisation_id, owner_id, lower(name));
--> statement-breakpoint
CREATE INDEX issues_activity_order_idx ON public.issues USING btree (organisation_id, ((- (floor((EXTRACT(epoch FROM (last_activity_at AT TIME ZONE 'UTC'::text)) * (1000)::numeric)))::bigint)), ((- (floor((EXTRACT(epoch FROM (created_at AT TIME ZONE 'UTC'::text)) * (1000)::numeric)))::bigint)), id);
--> statement-breakpoint
CREATE INDEX issues_activity_since_idx ON public.issues USING btree (organisation_id, last_activity_at);
--> statement-breakpoint
CREATE INDEX issues_created_order_idx ON public.issues USING btree (organisation_id, ((- (floor((EXTRACT(epoch FROM (created_at AT TIME ZONE 'UTC'::text)) * (1000)::numeric)))::bigint)), id);
--> statement-breakpoint
CREATE UNIQUE INDEX issues_creation_key_idx ON public.issues USING btree (organisation_id, created_by_id, idempotency_key) WHERE (idempotency_key IS NOT NULL);
--> statement-breakpoint
CREATE INDEX issues_manual_order_idx ON public.issues USING btree (organisation_id, number, id);
--> statement-breakpoint
CREATE INDEX issues_organisation_id_project_id_index ON public.issues USING btree (organisation_id, project_id);
--> statement-breakpoint
CREATE INDEX issues_parent_order_idx ON public.issues USING btree (organisation_id, parent_id, number, id);
--> statement-breakpoint
CREATE INDEX issues_priority_order_idx ON public.issues USING btree (organisation_id, COALESCE(NULLIF(priority, 0), 5), ((- (floor((EXTRACT(epoch FROM (created_at AT TIME ZONE 'UTC'::text)) * (1000)::numeric)))::bigint)), id);
--> statement-breakpoint
CREATE INDEX issues_ready_for_agents_idx ON public.issues USING btree (organisation_id) WHERE (ready_for_agents AND (assignee_id IS NULL) AND (archived_at IS NULL));
--> statement-breakpoint
CREATE INDEX pairing_invites_issuing_device ON public.pairing_invites USING btree (created_by_credential_id);
--> statement-breakpoint
CREATE INDEX pairing_invites_member ON public.pairing_invites USING btree (organisation_id, user_id);
--> statement-breakpoint
CREATE INDEX project_decision_issues_organisation_id_issue_id_index ON public.project_decision_issues USING btree (organisation_id, issue_id);
--> statement-breakpoint
CREATE INDEX project_decisions_organisation_id_project_id_decided_on_index ON public.project_decisions USING btree (organisation_id, project_id, decided_on);
--> statement-breakpoint
CREATE UNIQUE INDEX project_document_type_name ON public.project_document_types USING btree (organisation_id, lower(name));
--> statement-breakpoint
CREATE INDEX project_repositories_repository_index ON public.project_repositories USING btree (repository);
--> statement-breakpoint
CREATE INDEX project_updates_organisation_id_project_id_created_at_id_index ON public.project_updates USING btree (organisation_id, project_id, created_at, id);
--> statement-breakpoint
CREATE UNIQUE INDEX ships_fleet_name ON public.ships USING btree (fleet_id, lower(name));
--> statement-breakpoint
CREATE INDEX uploads_organisation_id_issue_id_kind_index ON public.uploads USING btree (organisation_id, issue_id, kind);
--> statement-breakpoint
CREATE UNIQUE INDEX user_agent_irc_nick ON public.users USING btree (organisation_id, lower((agent_irc_nick COLLATE "C"))) WHERE (agent_irc_nick IS NOT NULL);
--> statement-breakpoint
CREATE UNIQUE INDEX user_agent_name ON public.users USING btree (organisation_id, lower(display_name)) WHERE (agent_rank IS NOT NULL);
--> statement-breakpoint
CREATE INDEX users_agent_fleet ON public.users USING btree (agent_fleet_id);
--> statement-breakpoint
CREATE UNIQUE INDEX users_username ON public.users USING btree (organisation_id, lower((username COLLATE "C"))) WHERE (username IS NOT NULL);
--> statement-breakpoint
CREATE TRIGGER notify_access_initiative AFTER INSERT OR DELETE OR UPDATE OF owner_id, parent_id, fleet_id, archived ON public.initiatives FOR EACH ROW EXECUTE FUNCTION public.notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_membership AFTER INSERT OR DELETE OR UPDATE OF role ON public.initiative_memberships FOR EACH ROW EXECUTE FUNCTION public.notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_mode AFTER UPDATE OF initiative_access_mode ON public.organisations FOR EACH ROW WHEN ((old.initiative_access_mode IS DISTINCT FROM new.initiative_access_mode)) EXECUTE FUNCTION public.notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_project AFTER INSERT OR DELETE OR UPDATE OF initiative_id, archived_at ON public.projects FOR EACH ROW EXECUTE FUNCTION public.notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_user AFTER UPDATE OF active, role, token_role, agent_rank, agent_fleet_id ON public.users FOR EACH ROW WHEN ((((((old.active IS DISTINCT FROM new.active) OR (old.role IS DISTINCT FROM new.role)) OR (old.token_role IS DISTINCT FROM new.token_role)) OR (old.agent_rank IS DISTINCT FROM new.agent_rank)) OR (old.agent_fleet_id IS DISTINCT FROM new.agent_fleet_id))) EXECUTE FUNCTION public.notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER project_catalogue_repositories AFTER UPDATE OF initiative_id ON public.projects FOR EACH ROW WHEN (((new.initiative_id IS NOT NULL) AND (new.initiative_id IS DISTINCT FROM old.initiative_id))) EXECUTE FUNCTION public.subspace_project_catalogue_repositories();
--> statement-breakpoint
CREATE TRIGGER record_decision_outcome AFTER UPDATE OF status ON public.project_decisions FOR EACH ROW WHEN (((old.status = 'proposed'::text) AND (new.status = ANY (ARRAY['accepted'::text, 'rejected'::text])))) EXECUTE FUNCTION public.record_decision_outcome();
--> statement-breakpoint
CREATE TRIGGER record_github_pull_request_activity AFTER INSERT OR UPDATE OF github_updated_at, title, state ON public.github_pull_requests FOR EACH ROW EXECUTE FUNCTION public.record_github_pull_request_activity();
--> statement-breakpoint
CREATE TRIGGER subspace_issue_activity_audit AFTER INSERT ON public.issue_activity FOR EACH ROW EXECUTE FUNCTION public.subspace_audit_issue_activity();
--> statement-breakpoint
CREATE TRIGGER subspace_issue_activity_inbox AFTER INSERT ON public.issue_activity FOR EACH ROW EXECUTE FUNCTION public.subspace_issue_inbox();
--> statement-breakpoint
CREATE TRIGGER subspace_issue_activity_notification AFTER INSERT ON public.issue_activity FOR EACH ROW EXECUTE FUNCTION public.subspace_notify_issue_activity();
--> statement-breakpoint
CREATE TRIGGER subspace_issue_assigned_not_ready BEFORE INSERT OR UPDATE OF assignee_id, ready_for_agents ON public.issues FOR EACH ROW EXECUTE FUNCTION public.subspace_clear_assigned_ready_for_agents();
--> statement-breakpoint
CREATE TRIGGER subspace_retired_usernames_guard BEFORE DELETE OR UPDATE ON public.retired_usernames FOR EACH ROW EXECUTE FUNCTION public.subspace_retired_username_guard();
--> statement-breakpoint
CREATE TRIGGER subspace_users_agent_username BEFORE INSERT OR UPDATE OF agent_rank, agent_irc_nick, username ON public.users FOR EACH ROW EXECUTE FUNCTION public.subspace_agent_username();
--> statement-breakpoint
CREATE TRIGGER subspace_users_retire_username AFTER UPDATE ON public.users FOR EACH ROW WHEN (((old.username IS NOT NULL) AND (lower((old.username COLLATE "C")) IS DISTINCT FROM lower((new.username COLLATE "C"))))) EXECUTE FUNCTION public.subspace_retire_username();
--> statement-breakpoint
CREATE TRIGGER subspace_users_username_not_retired BEFORE INSERT OR UPDATE ON public.users FOR EACH ROW EXECUTE FUNCTION public.subspace_username_not_retired();
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT "agent_credentials_IJnypBhr5z4J_fkey" FOREIGN KEY (organisation_id, enrolment_token_id) REFERENCES public.enrolment_tokens(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT "agent_credentials_ldLnTx6w2SPH_fkey" FOREIGN KEY (organisation_id, pairing_invite_id) REFERENCES public.pairing_invites(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT "agent_credentials_moe6O1Qrdf2C_fkey" FOREIGN KEY (organisation_id, revoked_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT agent_credentials_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT "agent_credentials_u8BV8STg9dr5_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.agent_credentials
    ADD CONSTRAINT "agent_credentials_z1fhoPNy1SYa_fkey" FOREIGN KEY (organisation_id, created_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.audit_logs
    ADD CONSTRAINT audit_logs_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT "decision_outcomes_4dtbEVZysXJh_fkey" FOREIGN KEY (organisation_id, decision_id) REFERENCES public.project_decisions(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT "decision_outcomes_gRIuOkUyN21T_fkey" FOREIGN KEY (organisation_id, fleet_id) REFERENCES public.fleets(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT decision_outcomes_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.decision_outcomes
    ADD CONSTRAINT "decision_outcomes_w7zveBrYeZYy_fkey" FOREIGN KEY (organisation_id, recorded_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.enrolment_tokens
    ADD CONSTRAINT "enrolment_tokens_313ls2QGVxME_fkey" FOREIGN KEY (organisation_id, fleet_id) REFERENCES public.fleets(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.enrolment_tokens
    ADD CONSTRAINT "enrolment_tokens_9QiAaHjR4fJT_fkey" FOREIGN KEY (organisation_id, created_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.enrolment_tokens
    ADD CONSTRAINT "enrolment_tokens_liO949CCTWgJ_fkey" FOREIGN KEY (organisation_id, revoked_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.enrolment_tokens
    ADD CONSTRAINT enrolment_tokens_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.fleet_activity
    ADD CONSTRAINT fleet_activity_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.fleet_activity
    ADD CONSTRAINT "fleet_activity_uSuBuBRuF2qZ_fkey" FOREIGN KEY (organisation_id, fleet_id) REFERENCES public.fleets(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.fleets
    ADD CONSTRAINT fleets_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.github_deployment_statuses
    ADD CONSTRAINT "github_deployment_statuses_C0EDX9XXqd29_fkey" FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.github_poll_checkpoints
    ADD CONSTRAINT github_poll_checkpoints_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.github_pull_request_activity
    ADD CONSTRAINT "github_pull_request_activity_WhWNAzuRaA2c_fkey" FOREIGN KEY (organisation_id, pull_request_id) REFERENCES public.github_pull_requests(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.github_pull_request_activity
    ADD CONSTRAINT "github_pull_request_activity_ddcOFQtKssXs_fkey" FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.github_pull_requests
    ADD CONSTRAINT github_pull_requests_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_daily_updates
    ADD CONSTRAINT "initiative_daily_updates_D69DZ9JdKpoo_fkey" FOREIGN KEY (organisation_id, author_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_daily_updates
    ADD CONSTRAINT "initiative_daily_updates_Kh30RcUFxOvA_fkey" FOREIGN KEY (organisation_id, initiative_id) REFERENCES public.initiatives(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_daily_updates
    ADD CONSTRAINT initiative_daily_updates_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_fleets
    ADD CONSTRAINT "initiative_fleets_asevVyoovfn3_fkey" FOREIGN KEY (organisation_id, initiative_id) REFERENCES public.initiatives(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_fleets
    ADD CONSTRAINT "initiative_fleets_lXtR0Wv5bxg5_fkey" FOREIGN KEY (organisation_id, fleet_id) REFERENCES public.fleets(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_fleets
    ADD CONSTRAINT initiative_fleets_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_memberships
    ADD CONSTRAINT "initiative_memberships_Hq53YY1PCzOJ_fkey" FOREIGN KEY (organisation_id, initiative_id) REFERENCES public.initiatives(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_memberships
    ADD CONSTRAINT "initiative_memberships_WUWIgZUzmRin_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_memberships
    ADD CONSTRAINT initiative_memberships_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_repositories
    ADD CONSTRAINT "initiative_repositories_2n0sSgNINtSi_fkey" FOREIGN KEY (organisation_id, initiative_id) REFERENCES public.initiatives(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_repositories
    ADD CONSTRAINT initiative_repositories_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_stakeholders
    ADD CONSTRAINT "initiative_stakeholders_FcDApj3P2iEd_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_stakeholders
    ADD CONSTRAINT initiative_stakeholders_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiative_stakeholders
    ADD CONSTRAINT "initiative_stakeholders_pOM8ZHgItmj1_fkey" FOREIGN KEY (organisation_id, initiative_id) REFERENCES public.initiatives(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.initiatives
    ADD CONSTRAINT "initiatives_IJpJ0m73SB1s_fkey" FOREIGN KEY (organisation_id, parent_id) REFERENCES public.initiatives(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiatives
    ADD CONSTRAINT "initiatives_OVRK26iEq1Ko_fkey" FOREIGN KEY (organisation_id, owner_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiatives
    ADD CONSTRAINT "initiatives_oEAymN28lN0W_fkey" FOREIGN KEY (organisation_id, fleet_id) REFERENCES public.fleets(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.initiatives
    ADD CONSTRAINT initiatives_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_activity
    ADD CONSTRAINT "issue_activity_XZKUy7FhPsfq_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_activity
    ADD CONSTRAINT "issue_activity_YukOPnFwfGTc_fkey" FOREIGN KEY (organisation_id, actor_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_activity
    ADD CONSTRAINT issue_activity_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_comments
    ADD CONSTRAINT "issue_comments_7BlPvcBfthYd_fkey" FOREIGN KEY (organisation_id, author_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_comments
    ADD CONSTRAINT "issue_comments_V619K6CTScCM_fkey" FOREIGN KEY (organisation_id, resolved_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_comments
    ADD CONSTRAINT "issue_comments_XEFJSdB82h5k_fkey" FOREIGN KEY (organisation_id, issue_id, parent_comment_id) REFERENCES public.issue_comments(organisation_id, issue_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_comments
    ADD CONSTRAINT issue_comments_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_comments
    ADD CONSTRAINT "issue_comments_yHBZOWLq3I1z_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycle_results
    ADD CONSTRAINT "issue_cycle_results_NQ39Mdvhd4Ds_fkey" FOREIGN KEY (organisation_id, project_id, cycle_id) REFERENCES public.issue_cycles(organisation_id, project_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycle_results
    ADD CONSTRAINT "issue_cycle_results_bTAvMctFAY1S_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycle_results
    ADD CONSTRAINT issue_cycle_results_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycles
    ADD CONSTRAINT issue_cycles_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_cycles
    ADD CONSTRAINT "issue_cycles_z7xS9sZuZB1A_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_document_revisions
    ADD CONSTRAINT "issue_document_revisions_4xyHBFqes3RR_fkey" FOREIGN KEY (organisation_id, author_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_document_revisions
    ADD CONSTRAINT "issue_document_revisions_OafB9xCSBB0j_fkey" FOREIGN KEY (organisation_id, document_id) REFERENCES public.issue_documents(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_document_revisions
    ADD CONSTRAINT issue_document_revisions_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT "issue_documents_FhvK68IYJKhb_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT "issue_documents_Hz6PMCQBG1L3_fkey" FOREIGN KEY (organisation_id, original_project_id) REFERENCES public.projects(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT "issue_documents_NwDkd7ehK4Xn_fkey" FOREIGN KEY (organisation_id, document_type_id) REFERENCES public.project_document_types(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT issue_documents_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_documents
    ADD CONSTRAINT "issue_documents_uVGVdG1VBtpn_fkey" FOREIGN KEY (organisation_id, author_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_identifier_aliases
    ADD CONSTRAINT "issue_identifier_aliases_R48KDyyer2Q3_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_identifier_aliases
    ADD CONSTRAINT issue_identifier_aliases_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_labels
    ADD CONSTRAINT "issue_labels_KqiBAxG4uDDo_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_labels
    ADD CONSTRAINT "issue_labels_Lj1z9Q2Lzq40_fkey" FOREIGN KEY (organisation_id, label_id) REFERENCES public.labels(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_labels
    ADD CONSTRAINT issue_labels_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_notifications
    ADD CONSTRAINT "issue_notifications_CWS9R8a55RUR_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_notifications
    ADD CONSTRAINT issue_notifications_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_notifications
    ADD CONSTRAINT "issue_notifications_t5jg0ekAB5it_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_pull_request_links
    ADD CONSTRAINT "issue_pull_request_links_1NY4gsgCt6v2_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_pull_request_links
    ADD CONSTRAINT "issue_pull_request_links_8ygU1kVT3h8G_fkey" FOREIGN KEY (organisation_id, pull_request_id) REFERENCES public.github_pull_requests(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_pull_request_links
    ADD CONSTRAINT issue_pull_request_links_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_relations
    ADD CONSTRAINT issue_relations_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_relations
    ADD CONSTRAINT "issue_relations_tOtUgDWSuy0U_fkey" FOREIGN KEY (organisation_id, source_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_relations
    ADD CONSTRAINT "issue_relations_wFONTWAjBKl8_fkey" FOREIGN KEY (organisation_id, target_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_reviews
    ADD CONSTRAINT "issue_reviews_3Zcn6SVFof8X_fkey" FOREIGN KEY (organisation_id, recorded_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_reviews
    ADD CONSTRAINT "issue_reviews_IrpN5NdBIwm8_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_reviews
    ADD CONSTRAINT "issue_reviews_kbj1XY76mGHW_fkey" FOREIGN KEY (organisation_id, document_id, document_revision) REFERENCES public.issue_document_revisions(organisation_id, document_id, number) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_reviews
    ADD CONSTRAINT issue_reviews_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_subscriptions
    ADD CONSTRAINT "issue_subscriptions_CvbPaoegbqCP_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_subscriptions
    ADD CONSTRAINT issue_subscriptions_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_subscriptions
    ADD CONSTRAINT "issue_subscriptions_sDCVjuoLGE0r_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_todos
    ADD CONSTRAINT "issue_todos_0XBVA0J88hvw_fkey" FOREIGN KEY (organisation_id, updated_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_todos
    ADD CONSTRAINT "issue_todos_Ct7wvyUu4Akt_fkey" FOREIGN KEY (organisation_id, done_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_todos
    ADD CONSTRAINT "issue_todos_LFrZ2CJvbiW8_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_todos
    ADD CONSTRAINT "issue_todos_P7Jlab01fqL5_fkey" FOREIGN KEY (organisation_id, created_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issue_todos
    ADD CONSTRAINT issue_todos_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_views
    ADD CONSTRAINT "issue_views_OVW3dCtmNeup_fkey" FOREIGN KEY (organisation_id, owner_id) REFERENCES public.users(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issue_views
    ADD CONSTRAINT issue_views_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT "issues_JskMR9b2U8WQ_fkey" FOREIGN KEY (organisation_id, archived_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT "issues_OEPdDHabC3TT_fkey" FOREIGN KEY (organisation_id, project_id, cycle_id) REFERENCES public.issue_cycles(organisation_id, project_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT "issues_T8sUxXAwClp5_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT "issues_dF1ltgNdcpFJ_fkey" FOREIGN KEY (organisation_id, assignee_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT "issues_hXreMkhRfRqa_fkey" FOREIGN KEY (organisation_id, created_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT "issues_oC65RVcbm2gV_fkey" FOREIGN KEY (organisation_id, project_id, state_id) REFERENCES public.workflow_states(organisation_id, project_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT issues_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT issues_organisation_id_owner_id_users_organisation_id_id_fkey FOREIGN KEY (organisation_id, owner_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT issues_organisation_id_parent_id_issues_organisation_id_id_fkey FOREIGN KEY (organisation_id, parent_id) REFERENCES public.issues(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.issues
    ADD CONSTRAINT "issues_uOLKfZIy3YAL_fkey" FOREIGN KEY (organisation_id, project_id, milestone_id) REFERENCES public.project_milestones(organisation_id, project_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.labels
    ADD CONSTRAINT labels_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.member_activity
    ADD CONSTRAINT "member_activity_a3nMSKz7cpHN_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.member_activity
    ADD CONSTRAINT member_activity_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.member_identities
    ADD CONSTRAINT member_identities_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.member_identities
    ADD CONSTRAINT "member_identities_p3cJIt8Y6fjS_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.pairing_invites
    ADD CONSTRAINT "pairing_invites_O1nHHzjDzCVr_fkey" FOREIGN KEY (organisation_id, created_by_credential_id) REFERENCES public.agent_credentials(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.pairing_invites
    ADD CONSTRAINT pairing_invites_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.pairing_invites
    ADD CONSTRAINT "pairing_invites_pC9fSHAAllgW_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.pairing_invites
    ADD CONSTRAINT "pairing_invites_xfK6HULueFPT_fkey" FOREIGN KEY (organisation_id, created_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_issues
    ADD CONSTRAINT project_decision_issues_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_issues
    ADD CONSTRAINT "project_decision_issues_pC92h07rTqAS_fkey" FOREIGN KEY (organisation_id, decision_id) REFERENCES public.project_decisions(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_issues
    ADD CONSTRAINT "project_decision_issues_x9L083BvAv5s_fkey" FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_revisions
    ADD CONSTRAINT "project_decision_revisions_HbKHxDgJ777y_fkey" FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_decision_revisions
    ADD CONSTRAINT "project_decision_revisions_JLY8QLovbCpW_fkey" FOREIGN KEY (organisation_id, decision_id) REFERENCES public.project_decisions(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_4TuoIwyUn7K3_fkey" FOREIGN KEY (organisation_id, withdrawn_by_user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_CefCIoHDPw1T_fkey" FOREIGN KEY (organisation_id, primary_issue_id) REFERENCES public.issues(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_IYiWUiqhpLXs_fkey" FOREIGN KEY (organisation_id, made_by_user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_NjzNFb5kCJK3_fkey" FOREIGN KEY (organisation_id, supersedes_id) REFERENCES public.project_decisions(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_Ok4ZsSmvdZbM_fkey" FOREIGN KEY (organisation_id, assignee_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_gFeFr8udgMMu_fkey" FOREIGN KEY (organisation_id, superseded_by_id) REFERENCES public.project_decisions(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_hrVWkxmRK0WO_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT project_decisions_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_decisions
    ADD CONSTRAINT "project_decisions_u5OHgJuCtNg1_fkey" FOREIGN KEY (organisation_id, recorded_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_counters
    ADD CONSTRAINT "project_document_counters_Cp7UcIyp6uay_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_counters
    ADD CONSTRAINT project_document_counters_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_references
    ADD CONSTRAINT "project_document_references_1V5KZXh3GsPR_fkey" FOREIGN KEY (organisation_id, document_id) REFERENCES public.project_documents(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_references
    ADD CONSTRAINT "project_document_references_LN26kCgjTDvj_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_references
    ADD CONSTRAINT "project_document_references_mtFFCrcfng4t_fkey" FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_revisions
    ADD CONSTRAINT "project_document_revisions_vu2WnHUpUiVX_fkey" FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_revisions
    ADD CONSTRAINT "project_document_revisions_xr3qTJGtcdkf_fkey" FOREIGN KEY (organisation_id, document_id) REFERENCES public.project_documents(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_document_types
    ADD CONSTRAINT project_document_types_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_documents
    ADD CONSTRAINT "project_documents_Y3nhnPPo9ARf_fkey" FOREIGN KEY (organisation_id, type_id) REFERENCES public.project_document_types(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_documents
    ADD CONSTRAINT "project_documents_lPGsHn7pGHp9_fkey" FOREIGN KEY (organisation_id, author_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_documents
    ADD CONSTRAINT project_documents_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_milestones
    ADD CONSTRAINT "project_milestones_VBtZVqg8l0XW_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_milestones
    ADD CONSTRAINT "project_milestones_ZkjOQWwxhHWs_fkey" FOREIGN KEY (organisation_id, completed_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_milestones
    ADD CONSTRAINT project_milestones_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_repositories
    ADD CONSTRAINT "project_repositories_2ObWA3gy9GqN_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_repositories
    ADD CONSTRAINT project_repositories_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_review_requirements
    ADD CONSTRAINT "project_review_requirements_XhXJMgdsPOpE_fkey" FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_review_requirements
    ADD CONSTRAINT "project_review_requirements_mBkaurhxmbQu_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_updates
    ADD CONSTRAINT "project_updates_WHs7oSbzljy7_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.project_updates
    ADD CONSTRAINT "project_updates_lvXgV47zNRaX_fkey" FOREIGN KEY (organisation_id, author_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.project_updates
    ADD CONSTRAINT project_updates_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.projects
    ADD CONSTRAINT "projects_WYLBLgOsHsFQ_fkey" FOREIGN KEY (organisation_id, created_by_user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_organisation_id_lead_id_users_organisation_id_id_fkey FOREIGN KEY (organisation_id, lead_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.projects
    ADD CONSTRAINT projects_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.projects
    ADD CONSTRAINT "projects_qlQFqV8pXOUv_fkey" FOREIGN KEY (organisation_id, initiative_id) REFERENCES public.initiatives(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.retired_usernames
    ADD CONSTRAINT "retired_usernames_IgBQRpsBHDVC_fkey" FOREIGN KEY (organisation_id, user_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.retired_usernames
    ADD CONSTRAINT retired_usernames_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.ships
    ADD CONSTRAINT ships_organisation_id_fleet_id_fleets_organisation_id_id_fkey FOREIGN KEY (organisation_id, fleet_id) REFERENCES public.fleets(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.ships
    ADD CONSTRAINT ships_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT "uploads_iGiv5MGkEFu8_fkey" FOREIGN KEY (organisation_id, uploaded_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_organisation_id_issue_id_issues_organisation_id_id_fkey FOREIGN KEY (organisation_id, issue_id) REFERENCES public.issues(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT uploads_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.uploads
    ADD CONSTRAINT "uploads_r08n9QX8pVF5_fkey" FOREIGN KEY (organisation_id, source_issue_id) REFERENCES public.issues(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT "users_1ZSZOSE3zudA_fkey" FOREIGN KEY (organisation_id, deactivated_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT "users_KVgVvBDRAZdY_fkey" FOREIGN KEY (organisation_id, registered_by_id) REFERENCES public.users(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT "users_VZzs4FXQtVZz_fkey" FOREIGN KEY (organisation_id, agent_fleet_id) REFERENCES public.fleets(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT "users_njO6vz804QAF_fkey" FOREIGN KEY (organisation_id, agent_fleet_id, agent_ship_id) REFERENCES public.ships(organisation_id, fleet_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE ONLY public.workflow_states
    ADD CONSTRAINT "workflow_states_WKNsnuu6mIEF_fkey" FOREIGN KEY (organisation_id, project_id) REFERENCES public.projects(organisation_id, id);
--> statement-breakpoint
ALTER TABLE ONLY public.workflow_states
    ADD CONSTRAINT workflow_states_organisation_id_organisations_id_fkey FOREIGN KEY (organisation_id) REFERENCES public.organisations(id) ON DELETE CASCADE;
