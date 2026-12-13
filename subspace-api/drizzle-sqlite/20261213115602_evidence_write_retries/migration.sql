CREATE TABLE `evidence_write_retries` (
	`id` text PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', 1 + (random() & 3), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) NOT NULL,
	`organisation_id` text NOT NULL,
	`issue_id` text NOT NULL,
	`actor_id` text NOT NULL,
	`key` text NOT NULL,
	`target_id` text,
	`result_id` text,
	`media_ids` text NOT NULL,
	CONSTRAINT `fk_evidence_write_retries_organisation_id_organisations_id_fk` FOREIGN KEY (`organisation_id`) REFERENCES `organisations`(`id`) ON DELETE CASCADE,
	CONSTRAINT `fk_evidence_write_retries_organisation_id_issue_id_issues_organisation_id_id_fk` FOREIGN KEY (`organisation_id`,`issue_id`) REFERENCES `issues`(`organisation_id`,`id`) ON DELETE CASCADE,
	CONSTRAINT "evidence_write_retries_id_uuid" CHECK("id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "evidence_write_retries_organisation_id_uuid" CHECK("organisation_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "evidence_write_retries_issue_id_uuid" CHECK("issue_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "evidence_write_retries_actor_id_uuid" CHECK("actor_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "evidence_write_retries_target_id_uuid" CHECK("target_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "evidence_write_retries_result_id_uuid" CHECK("result_id" glob '[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f]-[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]'),
	CONSTRAINT "evidence_write_retries_media_ids_json" CHECK(json_valid("media_ids") and json_type("media_ids") = 'array')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `evidence_write_retries_add_key` ON `evidence_write_retries` (`organisation_id`,`actor_id`,`key`) WHERE "evidence_write_retries"."target_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX `evidence_write_retries_edit_key` ON `evidence_write_retries` (`organisation_id`,`target_id`,`actor_id`,`key`) WHERE "evidence_write_retries"."target_id" is not null;--> statement-breakpoint
CREATE INDEX `evidence_write_retries_pending_target` ON `evidence_write_retries` (`organisation_id`,`target_id`) WHERE "evidence_write_retries"."result_id" is null;
--> statement-breakpoint
-- Preserve published MCP edits, whose retries previously used their first image's key.
-- The activity source distinguishes these from REST single-image writes.
INSERT INTO evidence_write_retries
  (id, organisation_id, issue_id, actor_id, key, target_id, result_id, media_ids)
SELECT u.id, u.organisation_id, u.issue_id, u.uploaded_by_id, u.idempotency_key,
       u.evidence_id, u.evidence_id, json_array(u.id)
FROM uploads u
WHERE u.kind = 'evidence' AND u.evidence_id IS NOT NULL AND u.idempotency_key IS NOT NULL
  AND u.state <> 'pending'
  AND EXISTS (
    SELECT 1 FROM issue_activity a
    WHERE a.organisation_id = u.organisation_id AND a.issue_id = u.issue_id
      AND a.actor_id = u.uploaded_by_id AND a.kind = 'evidence.edited' AND a.source = 'mcp'
      AND a.data ->> 'addedMediaId' = CAST(u.id AS text)
  );
