ALTER TABLE "github_pull_request_activity" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "github_pull_request_activity" ADD COLUMN "state" text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_github_pull_request_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.github_updated_at IS NOT DISTINCT FROM OLD.github_updated_at
            AND NEW.title IS NOT DISTINCT FROM OLD.title
            AND NEW.state IS NOT DISTINCT FROM OLD.state THEN
            RETURN NEW;
        END IF;
    END IF;
    INSERT INTO github_pull_request_activity (organisation_id, pull_request_id, changed_at, observed_at, title, state)
    VALUES (NEW.organisation_id, NEW.id, NEW.github_updated_at, NEW.last_observed_at, NEW.title, NEW.state)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END;
$$;
