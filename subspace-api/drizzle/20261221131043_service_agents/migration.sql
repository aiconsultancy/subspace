CREATE TABLE "service_agents" (
	"organisation_id" uuid NOT NULL,
	"user_id" uuid PRIMARY KEY,
	"project_id" uuid NOT NULL,
	"assignee_id" uuid NOT NULL,
	"created_by_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "service_agents" ADD CONSTRAINT "service_agents_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "service_agents" ADD CONSTRAINT "service_agents_MASlYaP0mgN7_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "service_agents" ADD CONSTRAINT "service_agents_wRV9MlwvMthH_fkey" FOREIGN KEY ("organisation_id","project_id") REFERENCES "projects"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "service_agents" ADD CONSTRAINT "service_agents_ttJA5GartDDL_fkey" FOREIGN KEY ("organisation_id","assignee_id") REFERENCES "users"("organisation_id","id");--> statement-breakpoint
ALTER TABLE "service_agents" ADD CONSTRAINT "service_agents_yHtjsnWehsSs_fkey" FOREIGN KEY ("organisation_id","created_by_id") REFERENCES "users"("organisation_id","id");
