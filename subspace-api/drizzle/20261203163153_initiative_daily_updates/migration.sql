CREATE TABLE "initiative_daily_updates" (
	"organisation_id" uuid,
	"initiative_id" uuid,
	"report_date" date,
	"author_id" uuid NOT NULL,
	"body" text NOT NULL,
	"published_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "initiative_daily_updates_pkey" PRIMARY KEY("organisation_id","initiative_id","report_date")
);
--> statement-breakpoint
ALTER TABLE "initiative_daily_updates" ADD CONSTRAINT "initiative_daily_updates_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "initiative_daily_updates" ADD CONSTRAINT "initiative_daily_updates_Kh30RcUFxOvA_fkey" FOREIGN KEY ("organisation_id","initiative_id") REFERENCES "initiatives"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "initiative_daily_updates" ADD CONSTRAINT "initiative_daily_updates_D69DZ9JdKpoo_fkey" FOREIGN KEY ("organisation_id","author_id") REFERENCES "users"("organisation_id","id");
