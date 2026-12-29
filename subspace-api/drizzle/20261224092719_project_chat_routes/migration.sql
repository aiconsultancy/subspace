CREATE TABLE "project_chat_routes" (
	"organisation_id" uuid PRIMARY KEY,
	"routes" jsonb NOT NULL,
	CONSTRAINT "project_chat_routes_routes_json" CHECK (jsonb_typeof("routes") = 'array')
);
--> statement-breakpoint
ALTER TABLE "project_chat_routes" ADD CONSTRAINT "project_chat_routes_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;
