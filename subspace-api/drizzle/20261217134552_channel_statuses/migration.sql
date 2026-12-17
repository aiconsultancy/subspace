CREATE TABLE "channel_statuses" (
	"organisation_id" uuid,
	"fleet_id" uuid,
	"ship_id" uuid,
	"channel_key" text,
	"revision" integer,
	"author_id" uuid NOT NULL,
	"author" text NOT NULL,
	"audience_version" text NOT NULL,
	"fingerprint" text NOT NULL,
	"phase" text NOT NULL,
	"headline" text NOT NULL,
	"body" text NOT NULL,
	"next_step" text NOT NULL,
	"published_at" bigint NOT NULL,
	"checked_at" bigint NOT NULL,
	"next_due_at" bigint,
	CONSTRAINT "channel_statuses_pkey" PRIMARY KEY("organisation_id","fleet_id","channel_key","revision")
);
--> statement-breakpoint
ALTER TABLE "channel_statuses" ADD CONSTRAINT "channel_statuses_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_statuses" ADD CONSTRAINT "channel_statuses_4ahQBtrFQJ9v_fkey" FOREIGN KEY ("organisation_id","fleet_id") REFERENCES "fleets"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_statuses" ADD CONSTRAINT "channel_statuses_8OtBe6FI1tOv_fkey" FOREIGN KEY ("organisation_id","fleet_id","ship_id") REFERENCES "ships"("organisation_id","fleet_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "channel_statuses" ADD CONSTRAINT "channel_statuses_pzFKcVk6bCVN_fkey" FOREIGN KEY ("organisation_id","author_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;
