ALTER TABLE "organisations" ADD COLUMN "initiative_access_mode" text DEFAULT 'organisation' NOT NULL;--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_initiative_access_mode" CHECK ("initiative_access_mode" in ('organisation', 'scoped'));
--> statement-breakpoint
CREATE FUNCTION notify_initiative_access_changed() RETURNS trigger LANGUAGE plpgsql AS $$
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
CREATE TRIGGER notify_access_mode
AFTER UPDATE OF initiative_access_mode ON organisations
FOR EACH ROW WHEN (OLD.initiative_access_mode IS DISTINCT FROM NEW.initiative_access_mode)
EXECUTE FUNCTION notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_membership
AFTER INSERT OR UPDATE OF role OR DELETE ON initiative_memberships
FOR EACH ROW EXECUTE FUNCTION notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_initiative
AFTER INSERT OR UPDATE OF owner_id, parent_id, fleet_id, archived OR DELETE ON initiatives
FOR EACH ROW EXECUTE FUNCTION notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_project
AFTER INSERT OR UPDATE OF initiative_id, archived_at OR DELETE ON projects
FOR EACH ROW EXECUTE FUNCTION notify_initiative_access_changed();
--> statement-breakpoint
CREATE TRIGGER notify_access_user
AFTER UPDATE OF active, role, token_role, agent_rank, agent_fleet_id ON users
FOR EACH ROW WHEN ((OLD.active, OLD.role, OLD.token_role, OLD.agent_rank, OLD.agent_fleet_id)
  IS DISTINCT FROM (NEW.active, NEW.role, NEW.token_role, NEW.agent_rank, NEW.agent_fleet_id))
EXECUTE FUNCTION notify_initiative_access_changed();
