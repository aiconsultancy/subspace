ALTER TABLE "fleet_access_grants" ADD COLUMN "officer_code" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "fleet_access_grants" DROP CONSTRAINT "fleet_access_grants_opt_ins", ADD CONSTRAINT "fleet_access_grants_opt_ins" CHECK ("role" <> 'observer' or (not "pairing" and not "providers" and not "officer_code"));--> statement-breakpoint
UPDATE "fleet_access_grants" SET "officer_code" = true WHERE "role" IN ('admiral', 'fleetAdmin');
