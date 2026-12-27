CREATE TABLE "document_favourites" (
	"document_id" uuid,
	"organisation_id" uuid,
	"user_id" uuid,
	"rank" bigint NOT NULL,
	CONSTRAINT "document_favourites_pkey" PRIMARY KEY("organisation_id","user_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "document_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"project_id" uuid,
	"type_id" uuid,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "document_favourites_rank_idx" ON "document_favourites" ("organisation_id","user_id","rank","document_id");--> statement-breakpoint
CREATE INDEX "document_templates_home_idx" ON "document_templates" ("organisation_id","project_id","id");--> statement-breakpoint
ALTER TABLE "document_favourites" ADD CONSTRAINT "document_favourites_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_favourites" ADD CONSTRAINT "document_favourites_SBXpqlgGikzB_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_favourites" ADD CONSTRAINT "document_favourites_edSjtJydqqLD_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_templates" ADD CONSTRAINT "document_templates_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_templates" ADD CONSTRAINT "document_templates_vT6fe0oQjTzq_fkey" FOREIGN KEY ("organisation_id","project_id") REFERENCES "projects"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_templates" ADD CONSTRAINT "document_templates_WfSywOQY8uJ8_fkey" FOREIGN KEY ("organisation_id","type_id") REFERENCES "project_document_types"("organisation_id","id");
