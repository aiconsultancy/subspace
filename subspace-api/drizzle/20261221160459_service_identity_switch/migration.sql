CREATE TABLE "service_identity_switch" (
	"id" integer PRIMARY KEY,
	"enabled" boolean DEFAULT false NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "service_identity_switch_one" CHECK ("id" = 1)
);
--> statement-breakpoint
-- Migrated off. Nothing in this release turns it on: that needs proof that no older or unverified API
-- listener can serve this database or its copies (the API README, "Enabling service identities, and
-- rolling back"). scripts/service-identities.ts only reads it or turns it off.
INSERT INTO "service_identity_switch" ("id", "enabled") VALUES (1, false);
--> statement-breakpoint
-- A service identity's placement never changes, and it is reactivated only by code that marks the
-- transaction for that one user (subspace.service_reactivation, consumed here). Whatever code writes,
-- an older API's edit or reactivation fails rather than succeeding silently. Deactivation is never refused.
CREATE OR REPLACE FUNCTION subspace_service_agent_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.id) THEN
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
  IF NEW.active AND NOT OLD.active THEN
    IF current_setting('subspace.service_reactivation', true) IS DISTINCT FROM NEW.id::text THEN
      RAISE EXCEPTION 'A service identity is reactivated only by an API that knows service identities, while they are enabled.'
        USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM set_config('subspace.service_reactivation', '', true);
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER subspace_service_agent_guard BEFORE UPDATE ON "users" FOR EACH ROW
WHEN (NEW.agent_rank IS DISTINCT FROM OLD.agent_rank OR NEW.agent_fleet IS DISTINCT FROM OLD.agent_fleet
      OR NEW.agent_fleet_id IS DISTINCT FROM OLD.agent_fleet_id OR NEW.agent_ship IS DISTINCT FROM OLD.agent_ship
      OR NEW.agent_ship_id IS DISTINCT FROM OLD.agent_ship_id OR NEW.agent_irc_nick IS DISTINCT FROM OLD.agent_irc_nick
      OR NEW.username IS DISTINCT FROM OLD.username OR NEW.role IS DISTINCT FROM OLD.role
      OR NEW.subject IS DISTINCT FROM OLD.subject OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id
      OR (NEW.active AND NOT OLD.active))
EXECUTE FUNCTION subspace_service_agent_guard();
--> statement-breakpoint
-- A service identity's keys have the scope decisions alone, and no other key has it; a key never moves
-- to or from a service identity. Touching or revoking a key is unaffected.
CREATE OR REPLACE FUNCTION subspace_service_credential_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.user_id)
     AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id) THEN
    RAISE EXCEPTION 'A service identity''s key cannot move to another agent.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)
     IS DISTINCT FROM (NEW.scopes = ARRAY['decisions']::text[]) THEN
    RAISE EXCEPTION 'A service identity''s keys have the scope decisions alone, and no other key has it.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER subspace_service_credential_insert BEFORE INSERT ON "agent_credentials" FOR EACH ROW
EXECUTE FUNCTION subspace_service_credential_guard();
--> statement-breakpoint
CREATE TRIGGER subspace_service_credential_update BEFORE UPDATE OF scopes, user_id, organisation_id ON "agent_credentials" FOR EACH ROW
WHEN (NEW.scopes IS DISTINCT FROM OLD.scopes OR NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id)
EXECUTE FUNCTION subspace_service_credential_guard();
