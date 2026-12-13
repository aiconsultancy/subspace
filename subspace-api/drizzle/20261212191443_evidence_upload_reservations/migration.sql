ALTER TABLE "uploads" ADD COLUMN "write_lease_until" timestamp with time zone;--> statement-breakpoint
-- The replacement only relaxes ownership, so rows satisfying the old check also satisfy this one.
-- Skip the table scan while holding the exclusive DDL lock. New writes still enforce the check.
ALTER TABLE "uploads" DROP CONSTRAINT "upload_ownership", ADD CONSTRAINT "upload_ownership" CHECK ((
    ("kind" = 'chat' and "issue_id" is null and "project_id" is null and ("client_id" is not null or "state" = 'deleted') and "expires_at" is not null and "evidence_id" is null)
    or
    ("kind" in ('image', 'file') and "issue_id" is not null and "project_id" is null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'project' and "issue_id" is null and "project_id" is not null and "client_id" is null and "expires_at" is null and "evidence_id" is null)
    or
    ("kind" = 'evidence' and "issue_id" is not null and "project_id" is null and ("evidence_id" is not null or "state" in ('pending', 'deleted')) and "client_id" is null and "expires_at" is null)
  )) NOT VALID;
