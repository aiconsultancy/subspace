ALTER TABLE "uploads" ADD COLUMN "project_id" uuid;--> statement-breakpoint
CREATE INDEX "uploads_organisation_id_project_id_state_index" ON "uploads" ("organisation_id","project_id","state");--> statement-breakpoint
ALTER TABLE "uploads" ADD CONSTRAINT "uploads_8eIl1WdfKRhZ_fkey" FOREIGN KEY ("organisation_id","project_id") REFERENCES "projects"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "uploads" DROP CONSTRAINT "upload_ownership", ADD CONSTRAINT "upload_ownership" CHECK ((
    ("kind" = 'chat' and "issue_id" is null and "project_id" is null and "client_id" is not null and "expires_at" is not null and "evidence_id" is null)
    or
    ("kind" in ('image', 'file') and "issue_id" is not null and "project_id" is null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'project' and "issue_id" is null and "project_id" is not null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'evidence' and "issue_id" is not null and "project_id" is null and "evidence_id" is not null and "client_id" is null and "expires_at" is null)
  ));
