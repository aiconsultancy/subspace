ALTER TABLE "decision_outcomes" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
UPDATE decision_outcomes AS o
SET version = COALESCE(
  (SELECT max(r.number) FROM project_decision_revisions r
   WHERE r.organisation_id = o.organisation_id AND r.decision_id = o.decision_id
     AND r.snapshot->>'status' = o.status),
  (SELECT d.version FROM project_decisions d
   WHERE d.organisation_id = o.organisation_id AND d.id = o.decision_id)
);

--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.record_decision_outcome() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'proposed' THEN
    DELETE FROM decision_outcomes
    WHERE organisation_id = NEW.organisation_id AND decision_id = NEW.id
      AND delivered_at IS NULL;
    RETURN NEW;
  END IF;

  INSERT INTO decision_outcomes (
    organisation_id, decision_id, fleet_id, recorded_by_id, recorded_by_rank, status, version
  )
  SELECT NEW.organisation_id, NEW.id, u.agent_fleet_id, u.id, u.agent_rank, NEW.status, NEW.version
  FROM users u
  WHERE u.organisation_id = NEW.organisation_id AND u.id = NEW.recorded_by_id
    AND u.active AND u.agent_rank IN ('captain', 'rearAdmiral') AND u.agent_fleet_id IS NOT NULL
  ON CONFLICT (organisation_id, decision_id) DO UPDATE SET
    fleet_id = EXCLUDED.fleet_id,
    recorded_by_id = EXCLUDED.recorded_by_id,
    recorded_by_rank = EXCLUDED.recorded_by_rank,
    status = EXCLUDED.status,
    version = EXCLUDED.version,
    created_at = EXCLUDED.created_at,
    delivered_at = NULL;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER record_decision_outcome ON public.project_decisions;
--> statement-breakpoint
CREATE TRIGGER record_decision_outcome
AFTER UPDATE OF status ON public.project_decisions
FOR EACH ROW
WHEN (
  (OLD.status = 'proposed' AND NEW.status IN ('accepted', 'rejected'))
  OR (OLD.status IN ('accepted', 'rejected') AND NEW.status IN ('accepted', 'rejected', 'proposed'))
)
EXECUTE FUNCTION public.record_decision_outcome();
