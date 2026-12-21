CREATE TABLE "api_instances" (
	"id" uuid PRIMARY KEY,
	"compatibility" integer NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "service_agents" ADD COLUMN "deactivated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "service_agents" ADD COLUMN "suspended_at" timestamp with time zone;
