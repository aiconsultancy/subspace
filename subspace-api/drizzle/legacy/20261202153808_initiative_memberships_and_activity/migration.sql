CREATE TABLE "member_activity" (
	"organisation_id" uuid,
	"user_id" uuid,
	"last_active_at" timestamp with time zone NOT NULL,
	CONSTRAINT "member_activity_pkey" PRIMARY KEY("organisation_id","user_id")
);
--> statement-breakpoint
ALTER TABLE "initiative_memberships" ADD COLUMN "role" text DEFAULT 'contributor' NOT NULL;--> statement-breakpoint
ALTER TABLE "member_activity" ADD CONSTRAINT "member_activity_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "member_activity" ADD CONSTRAINT "member_activity_a3nMSKz7cpHN_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "initiative_memberships" ADD CONSTRAINT "initiative_memberships_role" CHECK ("role" in ('viewer', 'contributor'));
