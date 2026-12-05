CREATE TABLE `initiative_fleets` (
	`organisation_id` text NOT NULL,
	`initiative_id` text NOT NULL,
	`fleet_id` text NOT NULL,
	CONSTRAINT `initiative_fleets_pk` PRIMARY KEY(`organisation_id`, `initiative_id`, `fleet_id`),
	CONSTRAINT `fk_initiative_fleets_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_initiative_fleets_organisation_id_initiative_id_initiatives_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`initiative_id`) REFERENCES `initiatives`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_initiative_fleets_organisation_id_fleet_id_fleets_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`fleet_id`) REFERENCES `fleets`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "initiative_fleets_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "initiative_fleets_initiative_id_uuid" CHECK("initiative_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "initiative_fleets_fleet_id_uuid" CHECK("fleet_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]')
);
--> statement-breakpoint
CREATE TABLE `initiative_repositories` (
	`organisation_id` text NOT NULL,
	`initiative_id` text NOT NULL,
	`repository` text NOT NULL,
	`fleet_checkout_enabled` integer DEFAULT false NOT NULL,
	CONSTRAINT `initiative_repositories_pk` PRIMARY KEY(`organisation_id`, `initiative_id`, `repository`),
	CONSTRAINT `fk_initiative_repositories_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_initiative_repositories_organisation_id_initiative_id_initiatives_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`initiative_id`) REFERENCES `initiatives`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "initiative_repositories_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "initiative_repositories_initiative_id_uuid" CHECK("initiative_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "initiative_repositories_fleet_checkout_enabled_bool" CHECK("fleet_checkout_enabled" in (0, 1))
);
--> statement-breakpoint
CREATE INDEX `initiative_fleets_by_fleet` ON `initiative_fleets` (`organisation_id`,`fleet_id`);
--> statement-breakpoint
INSERT INTO initiative_repositories (organisation_id, initiative_id, repository, fleet_checkout_enabled)
SELECT p.organisation_id, p.initiative_id, r.repository,
       MAX(CASE WHEN p.archived_at IS NULL THEN r.fleet_checkout_enabled ELSE 0 END)
FROM projects p JOIN project_repositories r
  ON r.organisation_id = p.organisation_id AND r.project_id = p.id
WHERE p.initiative_id IS NOT NULL
GROUP BY p.organisation_id, p.initiative_id, r.repository;

--> statement-breakpoint
CREATE TRIGGER project_catalogue_repositories AFTER UPDATE OF initiative_id ON projects
WHEN NEW.initiative_id IS NOT NULL AND NEW.initiative_id IS NOT OLD.initiative_id
BEGIN
  INSERT INTO initiative_repositories (organisation_id, initiative_id, repository)
  SELECT NEW.organisation_id, NEW.initiative_id, repository
  FROM project_repositories
  WHERE organisation_id = NEW.organisation_id AND project_id = NEW.id
  ON CONFLICT (organisation_id, initiative_id, repository) DO NOTHING;
END;
