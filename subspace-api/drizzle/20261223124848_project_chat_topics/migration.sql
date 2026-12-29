CREATE TABLE "project_chat_topics" (
	"organisation_id" uuid,
	"project_id" uuid,
	"user_id" uuid,
	"topics" jsonb NOT NULL,
	CONSTRAINT "project_chat_topics_pkey" PRIMARY KEY("organisation_id","project_id","user_id"),
	CONSTRAINT "project_chat_topics_topics_json" CHECK (jsonb_typeof("topics") = 'array')
);
--> statement-breakpoint
ALTER TABLE "project_chat_topics" ADD CONSTRAINT "project_chat_topics_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_topics" ADD CONSTRAINT "project_chat_topics_xPAwABXuH7OK_fkey" FOREIGN KEY ("organisation_id","project_id") REFERENCES "projects"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_chat_topics" ADD CONSTRAINT "project_chat_topics_dDpkzU4v80Rg_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;
