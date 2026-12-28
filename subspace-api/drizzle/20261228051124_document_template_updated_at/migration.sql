ALTER TABLE "document_templates" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
-- Archiving is the only change to a template that was dated before.
UPDATE "document_templates" SET "updated_at" = "archived_at" WHERE "archived_at" IS NOT NULL;
