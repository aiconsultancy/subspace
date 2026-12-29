-- A key never moves to or from a service identity: an ownership change is refused when either the old or
-- the new owner is one, whatever its scopes.
CREATE OR REPLACE FUNCTION subspace_service_credential_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.organisation_id IS DISTINCT FROM OLD.organisation_id)
     AND (EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.user_id)
          OR EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)) THEN
    RAISE EXCEPTION 'A key cannot move to or from a service identity.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)
     IS DISTINCT FROM (NEW.scopes = ARRAY['decisions']::text[]) THEN
    RAISE EXCEPTION 'A service identity''s keys have the scope decisions alone, and no other key has it.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;
