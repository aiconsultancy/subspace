CREATE TABLE "initiative_fleets" (
	"organisation_id" uuid,
	"initiative_id" uuid,
	"fleet_id" uuid,
	CONSTRAINT "initiative_fleets_pkey" PRIMARY KEY("organisation_id","initiative_id","fleet_id")
);
--> statement-breakpoint
CREATE TABLE "initiative_repositories" (
	"organisation_id" uuid,
	"initiative_id" uuid,
	"repository" text,
	"fleet_checkout_enabled" boolean DEFAULT false NOT NULL,
	CONSTRAINT "initiative_repositories_pkey" PRIMARY KEY("organisation_id","initiative_id","repository")
);
--> statement-breakpoint
CREATE INDEX "initiative_fleets_organisation_id_fleet_id_index" ON "initiative_fleets" ("organisation_id","fleet_id");--> statement-breakpoint
ALTER TABLE "initiative_fleets" ADD CONSTRAINT "initiative_fleets_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "initiative_fleets" ADD CONSTRAINT "initiative_fleets_asevVyoovfn3_fkey" FOREIGN KEY ("organisation_id","initiative_id") REFERENCES "initiatives"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "initiative_fleets" ADD CONSTRAINT "initiative_fleets_lXtR0Wv5bxg5_fkey" FOREIGN KEY ("organisation_id","fleet_id") REFERENCES "fleets"("organisation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "initiative_repositories" ADD CONSTRAINT "initiative_repositories_organisation_id_organisations_id_fkey" FOREIGN KEY ("organisation_id") REFERENCES "organisations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "initiative_repositories" ADD CONSTRAINT "initiative_repositories_2n0sSgNINtSi_fkey" FOREIGN KEY ("organisation_id","initiative_id") REFERENCES "initiatives"("organisation_id","id") ON DELETE CASCADE;
--> statement-breakpoint
INSERT INTO initiative_repositories (organisation_id, initiative_id, repository, fleet_checkout_enabled)
SELECT p.organisation_id, p.initiative_id, r.repository,
       BOOL_OR(p.archived_at IS NULL AND r.fleet_checkout_enabled)
FROM projects p JOIN project_repositories r
  ON r.organisation_id = p.organisation_id AND r.project_id = p.id
WHERE p.initiative_id IS NOT NULL
GROUP BY p.organisation_id, p.initiative_id, r.repository;

--> statement-breakpoint
CREATE FUNCTION subspace_project_catalogue_repositories() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO initiative_repositories (organisation_id, initiative_id, repository)
  SELECT NEW.organisation_id, NEW.initiative_id, repository
  FROM project_repositories
  WHERE organisation_id = NEW.organisation_id AND project_id = NEW.id
  ON CONFLICT (organisation_id, initiative_id, repository) DO NOTHING;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER project_catalogue_repositories AFTER UPDATE OF initiative_id ON projects
FOR EACH ROW WHEN (NEW.initiative_id IS NOT NULL AND NEW.initiative_id IS DISTINCT FROM OLD.initiative_id)
EXECUTE FUNCTION subspace_project_catalogue_repositories();
