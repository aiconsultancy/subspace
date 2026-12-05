CREATE TABLE "fleet_activity" (
	"organisation_id" uuid,
	"fleet_id" uuid,
	"id" uuid,
	"actor_id" uuid NOT NULL,
	"actor_name" text NOT NULL,
	"kind" text NOT NULL,
	"outcome" text NOT NULL,
	"subject" text,
	"summary" text NOT NULL,
	"occurred_at_ms" bigint NOT NULL,
	CONSTRAINT "fleet_activity_pkey" PRIMARY KEY("organisation_id","fleet_id","id"),
	CONSTRAINT "fleet_activity_outcome" CHECK ("outcome" in ('ready', 'waiting', 'failed', 'info'))
);
--> statement-breakpoint
CREATE INDEX "fleet_activity_timeline" ON "fleet_activity" ("organisation_id","fleet_id","occurred_at_ms","id");--> statement-breakpoint
ALTER TABLE "fleet_activity" ADD CONSTRAINT "fleet_activity_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "fleet_activity" ADD CONSTRAINT "fleet_activity_uSuBuBRuF2qZ_fkey" FOREIGN KEY ("organisation_id","fleet_id") REFERENCES "fleets"("organisation_id","id") ON DELETE CASCADE;
