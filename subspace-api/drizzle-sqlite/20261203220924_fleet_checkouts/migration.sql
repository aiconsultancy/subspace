ALTER TABLE `project_repositories` ADD `fleet_checkout_enabled` integer DEFAULT false NOT NULL
  CONSTRAINT "project_repositories_fleet_checkout_enabled_bool"
  CHECK ("fleet_checkout_enabled" in (0, 1));
