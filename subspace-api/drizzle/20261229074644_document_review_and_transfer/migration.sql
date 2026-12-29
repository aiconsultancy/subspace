CREATE TABLE "document_review_drafts" (
	"organisation_id" uuid,
	"home_kind" text NOT NULL,
	"home_id" uuid NOT NULL,
	"document_id" uuid,
	"number" integer,
	"policy_version" integer NOT NULL,
	"base_version" integer NOT NULL,
	"base_revision_number" integer NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"restored_from_number" integer,
	"author_id" uuid NOT NULL,
	"status" text NOT NULL,
	"requester_id" uuid,
	"reviewer_id" uuid,
	"feedback" text,
	"passage" text,
	"published_revision_number" integer,
	CONSTRAINT "document_review_drafts_pkey" PRIMARY KEY("organisation_id","document_id","number"),
	CONSTRAINT "document_review_status" CHECK ("status" in ('draft', 'in-review', 'changes-requested', 'approved', 'superseded'))
);
--> statement-breakpoint
CREATE TABLE "document_review_policies" (
	"organisation_id" uuid,
	"home_kind" text,
	"home_id" uuid,
	"version" integer NOT NULL,
	"mode" text NOT NULL,
	"reviewer_ids" text NOT NULL,
	CONSTRAINT "document_review_policies_pkey" PRIMARY KEY("organisation_id","home_kind","home_id"),
	CONSTRAINT "document_review_home" CHECK ("home_kind" in ('project', 'initiative')),
	CONSTRAINT "document_review_mode" CHECK ("mode" in ('off', 'home-managers', 'named'))
);
--> statement-breakpoint
CREATE TABLE "document_sources" (
	"organisation_id" uuid,
	"home_kind" text,
	"home_id" uuid,
	"source_system" text,
	"source_path" text,
	"source_revision" text,
	"document_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"revision_number" integer,
	"draft_number" integer,
	"digest" text NOT NULL,
	CONSTRAINT "document_sources_pkey" PRIMARY KEY("organisation_id","home_kind","home_id","source_system","source_path","source_revision")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "one_document_review_request" ON "document_review_drafts" ("organisation_id","document_id") WHERE "status" = 'in-review';--> statement-breakpoint
CREATE UNIQUE INDEX "document_sources_history" ON "document_sources" ("organisation_id","document_id","sequence");--> statement-breakpoint
ALTER TABLE "document_review_drafts" ADD CONSTRAINT "document_review_drafts_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_review_drafts" ADD CONSTRAINT "document_review_drafts_jzu3A8KlNDKo_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_review_drafts" ADD CONSTRAINT "document_review_drafts_G1fItYyuzu8K_fkey" FOREIGN KEY ("organisation_id","author_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "document_review_drafts" ADD CONSTRAINT "document_review_drafts_ddywKB8Zwgkj_fkey" FOREIGN KEY ("organisation_id","requester_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "document_review_drafts" ADD CONSTRAINT "document_review_drafts_tOfO2kF4yEyw_fkey" FOREIGN KEY ("organisation_id","reviewer_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "document_review_policies" ADD CONSTRAINT "document_review_policies_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_sources" ADD CONSTRAINT "document_sources_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_sources" ADD CONSTRAINT "document_sources_AiLiJloLjqtd_fkey" FOREIGN KEY ("organisation_id","document_id") REFERENCES "project_documents"("organisation_id","id") ON DELETE CASCADE;
