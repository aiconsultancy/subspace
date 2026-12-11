ALTER TABLE `decision_outcomes` ADD `version` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
UPDATE decision_outcomes AS o
SET version = COALESCE(
  (SELECT max(r.number) FROM project_decision_revisions r
   WHERE r.organisation_id = o.organisation_id AND r.decision_id = o.decision_id
     AND json_extract(r.snapshot, '$.status') = o.status),
  (SELECT d.version FROM project_decisions d
   WHERE d.organisation_id = o.organisation_id AND d.id = o.decision_id)
);
