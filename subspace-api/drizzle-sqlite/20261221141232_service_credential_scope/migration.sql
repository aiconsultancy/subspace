PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_agent_credentials` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`user_id` text NOT NULL,
	`fingerprint` text NOT NULL,
	`algorithm` text NOT NULL,
	`certificate` text NOT NULL,
	`public_key` text NOT NULL,
	`scopes` text NOT NULL,
	`label` text,
	`created_by_id` text,
	`enrolment_token_id` text,
	`pairing_invite_id` text,
	`created_at` integer DEFAULT (cast(round(unixepoch('subsec') * 1000) as integer)) NOT NULL,
	`last_used_at` integer,
	`revoked_at` integer,
	`revoked_by_id` text,
	CONSTRAINT `fk_agent_credentials_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_agent_credentials_organisation_id_user_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`user_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_agent_credentials_organisation_id_created_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`created_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_agent_credentials_organisation_id_revoked_by_id_users_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`revoked_by_id`) REFERENCES `users`(`organisation_id`,`id`),
	CONSTRAINT `fk_agent_credentials_organisation_id_enrolment_token_id_enrolment_tokens_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`enrolment_token_id`) REFERENCES `enrolment_tokens`(`organisation_id`,`id`),
	CONSTRAINT `fk_agent_credentials_organisation_id_pairing_invite_id_pairing_invites_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`pairing_invite_id`) REFERENCES `pairing_invites`(`organisation_id`,`id`),
	CONSTRAINT `agent_credentials_scope_id` UNIQUE(`organisation_id`,`id`),
	CONSTRAINT "agent_credentials_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "agent_credentials_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "agent_credentials_user_id_uuid" CHECK("user_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "agent_credentials_created_by_id_uuid" CHECK("created_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "agent_credentials_enrolment_token_id_uuid" CHECK("enrolment_token_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "agent_credentials_pairing_invite_id_uuid" CHECK("pairing_invite_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "agent_credentials_revoked_by_id_uuid" CHECK("revoked_by_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "agent_credentials_fingerprint_hex" CHECK(length("fingerprint") = 64 and "fingerprint" not glob '*[^0-9a-f]*'),
	CONSTRAINT "agent_credentials_algorithm" CHECK("algorithm" in ('EdDSA', 'ES256')),
	CONSTRAINT "agent_credentials_scopes" CHECK(json_valid("scopes") and json_type("scopes") = 'array' and json_array_length("scopes") between 1 and 2 and json_type("scopes", '$[0]') = 'text' and json_extract("scopes", '$[0]') in ('api', 'irc', 'decisions') and (json_array_length("scopes") < 2 or (json_type("scopes", '$[1]') = 'text' and json_extract("scopes", '$[0]') <> 'decisions' and json_extract("scopes", '$[1]') in ('api', 'irc'))))
);
--> statement-breakpoint
INSERT INTO `__new_agent_credentials`(`id`, `organisation_id`, `user_id`, `fingerprint`, `algorithm`, `certificate`, `public_key`, `scopes`, `label`, `created_by_id`, `enrolment_token_id`, `pairing_invite_id`, `created_at`, `last_used_at`, `revoked_at`, `revoked_by_id`) SELECT `id`, `organisation_id`, `user_id`, `fingerprint`, `algorithm`, `certificate`, `public_key`, `scopes`, `label`, `created_by_id`, `enrolment_token_id`, `pairing_invite_id`, `created_at`, `last_used_at`, `revoked_at`, `revoked_by_id` FROM `agent_credentials`;--> statement-breakpoint
DROP TABLE `agent_credentials`;--> statement-breakpoint
ALTER TABLE `__new_agent_credentials` RENAME TO `agent_credentials`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `agent_credentials_pairing_invite` ON `agent_credentials` (`pairing_invite_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `agent_credentials_active_fingerprint` ON `agent_credentials` (`fingerprint`) WHERE "agent_credentials"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX `agent_credentials_revoked_fingerprint` ON `agent_credentials` (`fingerprint`) WHERE "agent_credentials"."revoked_at" is not null;--> statement-breakpoint
CREATE INDEX `agent_credentials_agent` ON `agent_credentials` (`organisation_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `agent_credentials_fingerprint` ON `agent_credentials` (`organisation_id`,`fingerprint`);
