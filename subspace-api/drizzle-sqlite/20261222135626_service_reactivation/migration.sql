ALTER TABLE `agent_credentials` ADD `restore_service` integer DEFAULT false NOT NULL CONSTRAINT agent_credentials_restore_service_bool CHECK ("restore_service" in (0, 1));
--> statement-breakpoint
DROP TRIGGER service_agent_reactivation;
--> statement-breakpoint
CREATE TRIGGER service_agent_reactivation BEFORE UPDATE OF active ON users
FOR EACH ROW WHEN NEW.active = 1 AND OLD.active = 0
  AND EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.id)
  AND NOT EXISTS (SELECT 1 FROM agent_credentials c WHERE c.user_id = OLD.id AND c.organisation_id = OLD.organisation_id
                  AND c.restore_service = 1 AND c.revoked_at IS NULL)
BEGIN
  SELECT RAISE(ABORT, 'A service identity cannot be reactivated without a new guarded key.');
END;
--> statement-breakpoint
CREATE TRIGGER service_restore_insert_only BEFORE UPDATE OF restore_service ON agent_credentials
FOR EACH ROW WHEN NEW.restore_service <> 0
BEGIN
  SELECT RAISE(ABORT, 'Only a new service key may restore the identity.');
END;
--> statement-breakpoint
CREATE TRIGGER service_restore AFTER INSERT ON agent_credentials
FOR EACH ROW WHEN NEW.restore_service <> 0
BEGIN
  SELECT RAISE(ABORT, 'Invalid service credential restore')
    WHERE NEW.restore_service <> 1 OR NEW.revoked_at IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM service_identity_switch WHERE id = 1 AND enabled = 1)
       OR NOT EXISTS (SELECT 1 FROM service_agents WHERE user_id = NEW.user_id AND organisation_id = NEW.organisation_id)
       OR EXISTS (SELECT 1 FROM agent_credentials WHERE user_id = NEW.user_id AND id <> NEW.id AND revoked_at IS NULL);
  UPDATE users SET active = 1, deactivated_at = NULL, deactivated_by_id = NULL,
    version = version + 1, updated_at = CAST(unixepoch('subsec') * 1000 AS INTEGER)
    WHERE id = NEW.user_id AND organisation_id = NEW.organisation_id AND active = 0;
  SELECT RAISE(ABORT, 'Service identity must be retired') WHERE changes() <> 1;
  UPDATE agent_credentials SET restore_service = 0 WHERE id = NEW.id;
END;
