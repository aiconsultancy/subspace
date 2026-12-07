CREATE TABLE "project_memberships" (
	"organisation_id" uuid,
	"project_id" uuid,
	"user_id" uuid,
	"role" text DEFAULT 'contributor' NOT NULL,
	CONSTRAINT "project_memberships_pkey" PRIMARY KEY("organisation_id","project_id","user_id"),
	CONSTRAINT "project_memberships_role" CHECK ("role" in ('viewer', 'contributor'))
);
--> statement-breakpoint
CREATE INDEX "project_memberships_organisation_id_user_id_index" ON "project_memberships" ("organisation_id","user_id");--> statement-breakpoint
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_fWEXrqC1A9zm_fkey" FOREIGN KEY ("organisation_id","project_id") REFERENCES "projects"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_VKtLqIJ212BS_fkey" FOREIGN KEY ("organisation_id","user_id") REFERENCES "users"("organisation_id","id") ON DELETE CASCADE;
--> statement-breakpoint
CREATE TRIGGER notify_access_project_membership AFTER INSERT OR DELETE OR UPDATE OF role
ON project_memberships FOR EACH ROW EXECUTE FUNCTION public.notify_initiative_access_changed();
