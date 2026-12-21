CREATE TABLE `service_identity_switch` (
	`id` integer PRIMARY KEY,
	`enabled` integer DEFAULT false NOT NULL,
	`changed_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	CONSTRAINT "service_identity_switch_one" CHECK("id" = 1),
	CONSTRAINT "service_identity_switch_enabled_bool" CHECK("enabled" in (0, 1))
);
--> statement-breakpoint
INSERT INTO `service_identity_switch` (`id`, `enabled`) VALUES (1, 0);
--> statement-breakpoint
-- The mark that lets one transaction reactivate one service identity; the trigger below consumes it.
CREATE TABLE `service_lifecycle_marks` (
	`user_id` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER `service_agent_placement` BEFORE UPDATE ON `users`
FOR EACH ROW WHEN (NEW.agent_rank IS NOT OLD.agent_rank OR NEW.agent_fleet IS NOT OLD.agent_fleet
  OR NEW.agent_fleet_id IS NOT OLD.agent_fleet_id OR NEW.agent_ship IS NOT OLD.agent_ship
  OR NEW.agent_ship_id IS NOT OLD.agent_ship_id OR NEW.agent_irc_nick IS NOT OLD.agent_irc_nick
  OR NEW.username IS NOT OLD.username OR NEW.role IS NOT OLD.role OR NEW.subject IS NOT OLD.subject
  OR NEW.organisation_id IS NOT OLD.organisation_id)
  AND EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.id)
BEGIN
  SELECT RAISE(ABORT, 'A service identity''s rank, fleet, ship, IRC nick, username, role and subject cannot change.');
END;
--> statement-breakpoint
CREATE TRIGGER `service_agent_reactivation` BEFORE UPDATE OF `active` ON `users`
FOR EACH ROW WHEN NEW.active = 1 AND OLD.active = 0
  AND EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.id)
  AND NOT EXISTS (SELECT 1 FROM service_lifecycle_marks m WHERE m.user_id = NEW.id)
BEGIN
  SELECT RAISE(ABORT, 'A service identity is reactivated only by an API that knows service identities, while they are enabled.');
END;
--> statement-breakpoint
CREATE TRIGGER `service_agent_reactivation_mark` AFTER UPDATE OF `active` ON `users`
FOR EACH ROW WHEN NEW.active = 1 AND OLD.active = 0
BEGIN
  DELETE FROM service_lifecycle_marks WHERE user_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER `service_credential_insert` BEFORE INSERT ON `agent_credentials`
FOR EACH ROW WHEN EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)
  IS NOT (json_array_length(NEW.scopes) = 1 AND json_extract(NEW.scopes, '$[0]') = 'decisions')
BEGIN
  SELECT RAISE(ABORT, 'A service identity''s keys have the scope decisions alone, and no other key has it.');
END;
--> statement-breakpoint
CREATE TRIGGER `service_credential_update` BEFORE UPDATE OF `scopes`, `user_id`, `organisation_id` ON `agent_credentials`
FOR EACH ROW WHEN (NEW.user_id IS NOT OLD.user_id OR NEW.organisation_id IS NOT OLD.organisation_id
    OR json(NEW.scopes) IS NOT json(OLD.scopes))
  AND (EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = OLD.organisation_id AND s.user_id = OLD.user_id)
    OR EXISTS (SELECT 1 FROM service_agents s WHERE s.organisation_id = NEW.organisation_id AND s.user_id = NEW.user_id)
    OR EXISTS (SELECT 1 FROM json_each(NEW.scopes) WHERE value = 'decisions'))
BEGIN
  SELECT RAISE(ABORT, 'A service identity''s keys keep their agent and the scope decisions alone.');
END;
