-- Only the recipient identity crosses LISTEN. Counts are read under current access.
CREATE FUNCTION subspace_notify_inbox() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_notify('subspace_issues', json_build_object(
      'organisationId', OLD.organisation_id, 'inboxUserId', OLD.user_id)::text);
  ELSE
    PERFORM pg_notify('subspace_issues', json_build_object(
      'organisationId', NEW.organisation_id, 'inboxUserId', NEW.user_id)::text);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER subspace_inbox_changed AFTER INSERT OR UPDATE OF read_at OR DELETE
ON issue_notifications FOR EACH ROW EXECUTE FUNCTION subspace_notify_inbox();
