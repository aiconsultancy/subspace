CREATE TABLE "issue_evidence" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"organisation_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"title" text NOT NULL,
	"note" text,
	"pull_request_url" text,
	"commit_sha" text,
	"created_by_id" uuid NOT NULL,
	"updated_by_id" uuid,
	"removed_by_id" uuid,
	"source" text DEFAULT 'rest' NOT NULL,
	"relayed_crew" jsonb,
	"version" integer DEFAULT 1 NOT NULL,
	"removed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "issue_evidence_organisation_id_issue_id_id_unique" UNIQUE("organisation_id","issue_id","id"),
	CONSTRAINT "issue_evidence_source" CHECK ("source" in ('rest', 'mcp'))
);
--> statement-breakpoint
ALTER TABLE "uploads" ADD COLUMN "evidence_id" uuid;--> statement-breakpoint
CREATE INDEX "issue_evidence_organisation_id_issue_id_created_at_index" ON "issue_evidence" ("organisation_id","issue_id","created_at");--> statement-breakpoint
CREATE INDEX "uploads_organisation_id_evidence_id_index" ON "uploads" ("organisation_id","evidence_id");--> statement-breakpoint
ALTER TABLE "issue_evidence" ADD CONSTRAINT "issue_evidence_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_evidence" ADD CONSTRAINT "issue_evidence_Zfw2JfxT3Qcu_fkey" FOREIGN KEY ("organisation_id","issue_id") REFERENCES "issues"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "issue_evidence" ADD CONSTRAINT "issue_evidence_ZfoSyblqXSlL_fkey" FOREIGN KEY ("organisation_id","created_by_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "issue_evidence" ADD CONSTRAINT "issue_evidence_XJS8ZESeYTbi_fkey" FOREIGN KEY ("organisation_id","updated_by_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "issue_evidence" ADD CONSTRAINT "issue_evidence_6lzVCJb2ONsf_fkey" FOREIGN KEY ("organisation_id","removed_by_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_8iTxvY1ne4ko_fkey" FOREIGN KEY ("organisation_id","issue_id","evidence_id") REFERENCES "issue_evidence"("organisation_id","issue_id","id");--> statement-breakpoint
ALTER TABLE "uploads" DROP CONSTRAINT "upload_ownership", ADD CONSTRAINT "upload_ownership" CHECK ((
    ("kind" = 'chat' and "issue_id" is null and "client_id" is not null and "expires_at" is not null and "evidence_id" is null)
    or
    ("kind" in ('image', 'file') and "issue_id" is not null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'evidence' and "issue_id" is not null and "evidence_id" is not null and "client_id" is null and "expires_at" is null)
  ));
