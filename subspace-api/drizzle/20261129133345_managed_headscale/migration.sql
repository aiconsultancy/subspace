ALTER TABLE "pairing_invites" ADD COLUMN "headscale_coordinator" text;--> statement-breakpoint
ALTER TABLE "pairing_invites" ADD COLUMN "headscale_key_id" text;--> statement-breakpoint
ALTER TABLE "pairing_invites" ADD COLUMN "headscale_removed_at" timestamp with time zone;
