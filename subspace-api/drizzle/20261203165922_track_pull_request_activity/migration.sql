CREATE TABLE "github_pull_request_activity" (
	"organisation_id" uuid,
	"pull_request_id" uuid,
	"changed_at" timestamp with time zone,
	"observed_at" timestamp with time zone NOT NULL,
	CONSTRAINT "github_pull_request_activity_pkey" PRIMARY KEY("organisation_id","pull_request_id","changed_at","observed_at")
);
--> statement-breakpoint
CREATE INDEX "github_pull_request_activity_organisation_id_observed_at_index" ON "github_pull_request_activity" ("organisation_id","observed_at");--> statement-breakpoint
ALTER TABLE "github_pull_request_activity" ADD CONSTRAINT "github_pull_request_activity_ddcOFQtKssXs_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "github_pull_request_activity" ADD CONSTRAINT "github_pull_request_activity_WhWNAzuRaA2c_fkey" FOREIGN KEY ("organisation_id","pull_request_id") REFERENCES "github_pull_requests"("organisation_id","id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE FUNCTION record_github_pull_request_activity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF NEW.github_updated_at IS NOT DISTINCT FROM OLD.github_updated_at
            AND NEW.title IS NOT DISTINCT FROM OLD.title
            AND NEW.state IS NOT DISTINCT FROM OLD.state THEN
            RETURN NEW;
        END IF;
    END IF;
    INSERT INTO github_pull_request_activity (organisation_id, pull_request_id, changed_at, observed_at)
    VALUES (NEW.organisation_id, NEW.id, NEW.github_updated_at, NEW.last_observed_at)
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER record_github_pull_request_activity
AFTER INSERT OR UPDATE OF github_updated_at, title, state ON github_pull_requests
FOR EACH ROW EXECUTE FUNCTION record_github_pull_request_activity();
