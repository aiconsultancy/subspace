CREATE TABLE `__new_fleet_access_grants` (
	`organisation_id` text NOT NULL,
	`fleet_id` text NOT NULL,
	`user_id` text NOT NULL,
	`preferred_officer` text,
	`preferred_crew` text,
	`role` text NOT NULL,
	`pairing` integer DEFAULT false NOT NULL,
	`officer_code` integer DEFAULT false NOT NULL,
	`providers` integer DEFAULT false NOT NULL,
	CONSTRAINT `fleet_access_grants_pk` PRIMARY KEY(`fleet_id`, `user_id`),
	CONSTRAINT `fk_fleet_access_grants_organisation_id_fleet_id_fleets_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`fleet_id`) REFERENCES `fleets`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_fleet_access_grants_organisation_id_user_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`user_id`) REFERENCES `users`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "fleet_access_grants_role" CHECK("role" in ('observer', 'admiral', 'fleetAdmin')),
	CONSTRAINT "fleet_access_grants_opt_ins" CHECK("role" <> 'observer' or (not "pairing" and not "providers" and not "officer_code")),
	CONSTRAINT "fleet_access_grants_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_access_grants_fleet_id_uuid" CHECK("fleet_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_access_grants_user_id_uuid" CHECK("user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_access_grants_pairing_bool" CHECK("pairing" in (0, 1)),
	CONSTRAINT "fleet_access_grants_providers_bool" CHECK("providers" in (0, 1)),
	CONSTRAINT "fleet_access_grants_officer_code_bool" CHECK("officer_code" in (0, 1))
);
--> statement-breakpoint
INSERT INTO `__new_fleet_access_grants`(`organisation_id`, `fleet_id`, `user_id`, `preferred_officer`, `preferred_crew`, `role`, `pairing`, `providers`, `officer_code`) SELECT `organisation_id`, `fleet_id`, `user_id`, `preferred_officer`, `preferred_crew`, `role`, `pairing`, `providers`, `role` IN ('admiral', 'fleetAdmin') FROM `fleet_access_grants`;--> statement-breakpoint
DROP TABLE `fleet_access_grants`;--> statement-breakpoint
ALTER TABLE `__new_fleet_access_grants` RENAME TO `fleet_access_grants`;
