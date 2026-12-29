CREATE TABLE `project_chat_routes` (
	`organisation_id` text PRIMARY KEY,
	`routes` text NOT NULL,
	CONSTRAINT `fk_project_chat_routes_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT "project_chat_routes_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "project_chat_routes_routes_json" CHECK(json_valid("routes") and json_type("routes") = 'array')
);
