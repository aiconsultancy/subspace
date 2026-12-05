CREATE TABLE "project_document_references" (
	"organisation_id" uuid,
	"project_id" uuid,
	"document_id" uuid,
	CONSTRAINT "project_document_references_pkey" PRIMARY KEY("organisation_id","project_id","document_id")
);
--> statement-breakpoint
CREATE TABLE "project_document_revisions" (
	"organisation_id" uuid,
	"document_id" uuid,
	"number" integer,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_document_revisions_pkey" PRIMARY KEY("organisation_id","document_id","number")
);
--> statement-breakpoint
CREATE TABLE "project_document_types" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"name" text NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "project_document_types_organisation_id_id_unique" UNIQUE("organisation_id","id")
);
--> statement-breakpoint
CREATE TABLE "project_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"type_id" uuid,
	"author_id" uuid NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"revision_number" integer DEFAULT 1 NOT NULL,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_documents_organisation_id_id_unique" UNIQUE("organisation_id","id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "project_document_type_name" ON "project_document_types" ("organisation_id",lower("name"));--> statement-breakpoint
ALTER TABLE "project_document_references" ADD CONSTRAINT "project_document_references_mtFFCrcfng4t_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_document_references" ADD CONSTRAINT "project_document_references_LN26kCgjTDvj_fkey" FOREIGN KEY ("organisation_id","project_id") REFERENCES "projects"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_document_references" ADD CONSTRAINT "project_document_references_1V5KZXh3GsPR_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_document_revisions" ADD CONSTRAINT "project_document_revisions_vu2WnHUpUiVX_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_document_revisions" ADD CONSTRAINT "project_document_revisions_xr3qTJGtcdkf_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_document_types" ADD CONSTRAINT "project_document_types_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_Y3nhnPPo9ARf_fkey" FOREIGN KEY ("organisation_id","type_id") REFERENCES "project_document_types"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "project_documents" ADD CONSTRAINT "project_documents_lPGsHn7pGHp9_fkey" FOREIGN KEY ("organisation_id","author_id") REFERENCES "users"("organisation_id","id");
