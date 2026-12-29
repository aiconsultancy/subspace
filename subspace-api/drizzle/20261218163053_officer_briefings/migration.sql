CREATE TABLE "channel_assignments" (
	"user_id" uuid PRIMARY KEY,
	"generation" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "channel_requests" (
	"organisation_id" uuid,
	"fleet_id" uuid,
	"ship_id" uuid,
	"channel_key" text,
	"requests" text NOT NULL,
	CONSTRAINT "channel_requests_pkey" PRIMARY KEY("organisation_id","fleet_id","channel_key")
);
--> statement-breakpoint
CREATE TABLE "github_poll_failures" (
	"organisation_id" uuid,
	"repository" text,
	"failure" text NOT NULL,
	CONSTRAINT "github_poll_failures_pkey" PRIMARY KEY("organisation_id","repository")
);
--> statement-breakpoint
CREATE TABLE "github_pull_reviews" (
	"organisation_id" uuid,
	"repository" text,
	"number" integer,
	"login" text,
	"head_sha" text,
	"verdict" text NOT NULL,
	"observed_at" bigint NOT NULL,
	"submitted_at" text NOT NULL,
	"review_id" text NOT NULL,
	CONSTRAINT "github_pull_reviews_pkey" PRIMARY KEY("organisation_id","repository","number","login","head_sha")
);
--> statement-breakpoint
ALTER TABLE "channel_statuses" ADD COLUMN "maintenance" text;--> statement-breakpoint
ALTER TABLE "channel_statuses" ADD COLUMN "write_revision" integer;--> statement-breakpoint
ALTER TABLE "github_pull_requests" ADD COLUMN "head_sha" text;--> statement-breakpoint
ALTER TABLE "github_pull_requests" ADD COLUMN "closure_verified_at" bigint;--> statement-breakpoint
ALTER TABLE "channel_assignments" ADD CONSTRAINT "channel_assignments_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_requests" ADD CONSTRAINT "channel_requests_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_requests" ADD CONSTRAINT "channel_requests_t5H3HMq2oE3L_fkey" FOREIGN KEY ("organisation_id","fleet_id") REFERENCES "fleets"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_requests" ADD CONSTRAINT "channel_requests_xJSOkpE4zoIL_fkey" FOREIGN KEY ("organisation_id","fleet_id","ship_id") REFERENCES "ships"("organisation_id","fleet_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "github_poll_failures" ADD CONSTRAINT "github_poll_failures_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "github_pull_reviews" ADD CONSTRAINT "github_pull_reviews_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE FUNCTION advance_channel_assignment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO channel_assignments(user_id, generation) VALUES (NEW.id, 1)
  ON CONFLICT(user_id) DO UPDATE SET generation = channel_assignments.generation + 1;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER advance_channel_assignment AFTER UPDATE OF active, agent_fleet_id, agent_ship_id, agent_rank ON users
FOR EACH ROW WHEN ((OLD.active,OLD.agent_fleet_id,OLD.agent_ship_id,OLD.agent_rank)
 IS DISTINCT FROM (NEW.active,NEW.agent_fleet_id,NEW.agent_ship_id,NEW.agent_rank))
EXECUTE FUNCTION advance_channel_assignment();
