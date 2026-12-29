ALTER TABLE "agent_credentials" ADD COLUMN "restore_service" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION subspace_service_agent_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.id) THEN
    RETURN NEW;
  END IF;
  IF NEW.agent_rank IS DISTINCT FROM OLD.agent_rank OR NEW.agent_fleet IS DISTINCT FROM OLD.agent_fleet
     OR NEW.agent_fleet_id IS DISTINCT FROM OLD.agent_fleet_id OR NEW.agent_ship IS DISTINCT FROM OLD.agent_ship
     OR NEW.agent_ship_id IS DISTINCT FROM OLD.agent_ship_id OR NEW.agent_irc_nick IS DISTINCT FROM OLD.agent_irc_nick
     OR NEW.username IS DISTINCT FROM OLD.username OR NEW.role IS DISTINCT FROM OLD.role
     OR NEW.subject IS DISTINCT FROM OLD.subject OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id THEN
    RAISE EXCEPTION 'A service identity''s rank, fleet, ship, IRC nick, username, role and subject cannot change.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.active AND NOT OLD.active AND NOT EXISTS (
    SELECT 1 FROM agent_credentials c WHERE c.user_id = OLD.id AND c.organisation_id = OLD.organisation_id
      AND c.restore_service AND c.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'A service identity cannot be reactivated without a new guarded key.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- Only the INSERT can carry this request. A refusal aborts the key insert itself.
CREATE FUNCTION subspace_restore_service() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' OR NEW.revoked_at IS NOT NULL
     OR NOT EXISTS (SELECT 1 FROM service_identity_switch WHERE id = 1 AND enabled)
     OR NOT EXISTS (SELECT 1 FROM service_agents WHERE user_id = NEW.user_id AND organisation_id = NEW.organisation_id)
     OR EXISTS (SELECT 1 FROM agent_credentials WHERE user_id = NEW.user_id AND id <> NEW.id AND revoked_at IS NULL) THEN
    RAISE EXCEPTION 'Invalid service credential restore' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE users SET active = true, deactivated_at = NULL, deactivated_by_id = NULL,
    version = version + 1, updated_at = now()
    WHERE id = NEW.user_id AND organisation_id = NEW.organisation_id AND NOT active;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Service identity must be retired' USING ERRCODE = 'insufficient_privilege';
  END IF;
  UPDATE agent_credentials SET restore_service = false WHERE id = NEW.id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER subspace_restore_service AFTER INSERT OR UPDATE OF restore_service ON agent_credentials
FOR EACH ROW WHEN (NEW.restore_service) EXECUTE FUNCTION subspace_restore_service();
