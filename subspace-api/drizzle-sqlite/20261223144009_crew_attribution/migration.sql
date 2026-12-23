ALTER TABLE `issue_todos` ADD `relayed_crew` text CONSTRAINT "issue_todos_relayed_crew_json" CHECK(json_valid("relayed_crew") and json_type("relayed_crew") = 'object');--> statement-breakpoint
ALTER TABLE `issue_todos` ADD `updated_relayed_crew` text CONSTRAINT "issue_todos_updated_relayed_crew_json" CHECK(json_valid("updated_relayed_crew") and json_type("updated_relayed_crew") = 'object');--> statement-breakpoint
ALTER TABLE `uploads` ADD `relayed_crew` text CONSTRAINT "uploads_relayed_crew_json" CHECK(json_valid("relayed_crew") and json_type("relayed_crew") = 'object');
