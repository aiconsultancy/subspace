CREATE INDEX "issue_evidence_live_issue_created_idx" ON "issue_evidence" ("organisation_id","issue_id","created_at","id") WHERE "removed_at" is null;
