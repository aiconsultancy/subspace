CREATE TABLE `fleet_access` (
	`fleet_id` text PRIMARY KEY,
	`version` integer DEFAULT 0 NOT NULL,
	`grants_initialised` integer DEFAULT false NOT NULL,
	`all_members_observer` integer DEFAULT false NOT NULL,
	CONSTRAINT `fk_fleet_access_fleet_id_fleets_id_fk` FOREIGN KEY (`fleet_id`) REFERENCES `fleets`(`id`) ON DELETE CASCADE,
	CONSTRAINT "fleet_access_fleet_id_uuid" CHECK("fleet_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_access_all_members_observer_bool" CHECK("all_members_observer" in (0, 1)),
	CONSTRAINT "fleet_access_grants_initialised_bool" CHECK("grants_initialised" in (0, 1))
);
--> statement-breakpoint
CREATE TABLE `fleet_access_grants` (
	`organisation_id` text NOT NULL,
	`fleet_id` text NOT NULL,
	`user_id` text NOT NULL,
	`role` text NOT NULL,
	`pairing` integer DEFAULT false NOT NULL,
	`providers` integer DEFAULT false NOT NULL,
	CONSTRAINT `fleet_access_grants_pk` PRIMARY KEY(`fleet_id`, `user_id`),
	CONSTRAINT `fk_fleet_access_grants_organisation_id_fleet_id_fleets_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`fleet_id`) REFERENCES `fleets`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_fleet_access_grants_organisation_id_user_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`user_id`) REFERENCES `users`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "fleet_access_grants_role" CHECK("role" in ('observer', 'admiral', 'fleetAdmin')),
	CONSTRAINT "fleet_access_grants_opt_ins" CHECK("role" <> 'observer' or (not "pairing" and not "providers")),
	CONSTRAINT "fleet_access_grants_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_access_grants_fleet_id_uuid" CHECK("fleet_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_access_grants_user_id_uuid" CHECK("user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_access_grants_pairing_bool" CHECK("pairing" in (0, 1)),
	CONSTRAINT "fleet_access_grants_providers_bool" CHECK("providers" in (0, 1))
);
--> statement-breakpoint
CREATE TABLE `fleet_service_catalogue` (
	`fleet_id` text PRIMARY KEY,
	`stargate_origin` text,
	`agentsview_origin` text,
	`officer_code` integer DEFAULT false NOT NULL,
	`providers` integer DEFAULT false NOT NULL,
	`opencode_roster` text DEFAULT '[]' NOT NULL,
	CONSTRAINT `fk_fleet_service_catalogue_fleet_id_fleets_id_fk` FOREIGN KEY (`fleet_id`) REFERENCES `fleets`(`id`) ON DELETE CASCADE,
	CONSTRAINT "fleet_service_catalogue_fleet_id_uuid" CHECK("fleet_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "fleet_service_catalogue_officer_code_bool" CHECK("officer_code" in (0, 1)),
	CONSTRAINT "fleet_service_catalogue_providers_bool" CHECK("providers" in (0, 1))
);
