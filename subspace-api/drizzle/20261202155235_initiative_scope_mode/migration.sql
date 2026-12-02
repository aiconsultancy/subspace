ALTER TABLE "organisations" ADD COLUMN "initiative_access_mode" text DEFAULT 'organisation' NOT NULL;--> statement-breakpoint
ALTER TABLE "organisations" ADD CONSTRAINT "organisations_initiative_access_mode" CHECK ("initiative_access_mode" in ('organisation', 'scoped'));
