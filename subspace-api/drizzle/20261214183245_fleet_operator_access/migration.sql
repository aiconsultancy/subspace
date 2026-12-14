CREATE TABLE "fleet_access" (
	"fleet_id" uuid PRIMARY KEY,
	"version" integer DEFAULT 0 NOT NULL,
	"grants_initialised" boolean DEFAULT false NOT NULL,
	"all_members_observer" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fleet_access_grants" (
	"organisation_id" uuid NOT NULL,
	"fleet_id" uuid,
	"user_id" uuid,
	"role" text NOT NULL,
	"pairing" boolean DEFAULT false NOT NULL,
	"providers" boolean DEFAULT false NOT NULL,
	CONSTRAINT "fleet_access_grants_pkey" PRIMARY KEY("fleet_id","user_id"),
	CONSTRAINT "fleet_access_grants_role" CHECK ("role" in ('observer', 'admiral', 'fleetAdmin')),
	CONSTRAINT "fleet_access_grants_opt_ins" CHECK ("role" <> 'observer' or (not "pairing" and not "providers"))
);
--> statement-breakpoint
CREATE TABLE "fleet_service_catalogue" (
	"fleet_id" uuid PRIMARY KEY,
	"stargate_origin" text,
	"agentsview_origin" text,
	"officer_code" boolean DEFAULT false NOT NULL,
	"providers" boolean DEFAULT false NOT NULL,
	"opencode_roster" text DEFAULT '[]' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "fleet_access" ADD CONSTRAINT "fleet_access_fleet_id_fleets_id_fkey" FOREIGN KEY ("fleet_id") REFERENCES "fleets"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "fleet_access_grants" ADD CONSTRAINT "fleet_access_grants_R2QZzVqluhGc_fkey" FOREIGN KEY ("organisation_id","fleet_id") REFERENCES "fleets"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "fleet_access_grants" ADD CONSTRAINT "fleet_access_grants_TdnmZbWTUn8i_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "fleet_service_catalogue" ADD CONSTRAINT "fleet_service_catalogue_fleet_id_fleets_id_fkey" FOREIGN KEY ("fleet_id") REFERENCES "fleets"("id") ON DELETE CASCADE;
