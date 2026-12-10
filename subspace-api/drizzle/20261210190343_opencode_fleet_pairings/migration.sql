CREATE TABLE "opencode_fleet_pairings" (
	"id" uuid PRIMARY KEY,
	"fleet_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"code_digest" text NOT NULL UNIQUE,
	"invite_expires_at" bigint NOT NULL,
	"access_expires_at" bigint,
	"server_grants" text
);
--> statement-breakpoint
ALTER TABLE "opencode_fleet_pairings" ADD CONSTRAINT "opencode_fleet_pairings_fleet_id_fleets_id_fkey" FOREIGN KEY ("fleet_id") REFERENCES "fleets"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "opencode_fleet_pairings" ADD CONSTRAINT "opencode_fleet_pairings_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "opencode_fleet_pairings" ADD CONSTRAINT "opencode_fleet_pairings_device_id_agent_credentials_id_fkey" FOREIGN KEY ("device_id") REFERENCES "agent_credentials"("id") ON DELETE CASCADE;
