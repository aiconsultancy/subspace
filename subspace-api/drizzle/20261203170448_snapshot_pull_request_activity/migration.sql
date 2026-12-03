ALTER TABLE "github_pull_request_activity" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "github_pull_request_activity" ADD COLUMN "state" text;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION record_github_pull_request_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO github_pull_request_activity (organisation_id, pull_request_id, changed_at, observed_at, title, state)
    VALUES (NEW.organisation_id, NEW.id, NEW.github_updated_at, NEW.last_observed_at, NEW.title, NEW.state)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END;
$$;
