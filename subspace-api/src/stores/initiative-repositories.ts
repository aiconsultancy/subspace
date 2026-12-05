import { sql, type SQL } from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type { postgresRows } from "./fleet-reads/queries";

/** Retain project repository links when a project is placed in an initiative. */
export const catalogueProjectRepositories = (organisationId: string, projectId: string) => sql`
  insert into initiative_repositories (organisation_id, initiative_id, repository)
  select p.organisation_id, p.initiative_id, r.repository
  from projects p join project_repositories r
    on r.organisation_id = p.organisation_id and r.project_id = p.id
  where p.organisation_id = ${organisationId.toLowerCase()} and p.id = ${projectId.toLowerCase()}
    and p.initiative_id is not null
  on conflict (organisation_id, initiative_id, repository) do nothing`;

/** Invalidate checkout drafts held by clients editing the linked project mappings. */
export function bumpLinkedProjectVersions(
  org: string,
  initiative: SQL,
  repositories: readonly string[],
  exceptProject?: string,
) {
  const names = sql.join(
    repositories.map((name) => sql`${name}`),
    sql`, `,
  );
  return sql`update projects set version = version + 1
    where organisation_id = ${org} and initiative_id = (${initiative})
      ${exceptProject ? sql`and id <> ${exceptProject}` : sql.empty()}
      and exists (select 1 from project_repositories r
        where r.organisation_id = projects.organisation_id and r.project_id = projects.id
          and r.repository in (${names}))`;
}

const initiativeRepositoryScope = (organisationId: string, initiativeId: string) =>
  sql`organisation_id = ${organisationId.toLowerCase()} and initiative_id = ${initiativeId.toLowerCase()}`;

type ReadRows = ReturnType<typeof postgresRows>;
type StoredRepository = { repository: string; fleetCheckoutEnabled: number | boolean };

export function readInitiativeCatalogue(
  read: ReadRows,
  organisationId: string,
  initiativeId: string,
) {
  return Effect.map(
    read<StoredRepository>(sql`select repository, fleet_checkout_enabled as "fleetCheckoutEnabled"
    from initiative_repositories where ${initiativeRepositoryScope(organisationId, initiativeId)} order by repository`),
    (items) =>
      items.map(({ repository, fleetCheckoutEnabled }) => ({
        repository,
        fleetCheckoutEnabled: Boolean(fleetCheckoutEnabled),
      })),
  );
}

export function editInitiativeCatalogue(
  read: ReadRows,
  run: (query: SQL) => Effect.Effect<unknown, EffectDrizzleQueryError>,
) {
  return {
    list: (org: string, id: string) => readInitiativeCatalogue(read, org, id),
    linked: (org: string, id: string, repository: string) =>
      Effect.map(
        read(sql`select 1 from project_repositories r join projects p
      on r.organisation_id = p.organisation_id and r.project_id = p.id
      where p.organisation_id = ${org} and p.initiative_id = ${id} and r.repository = ${repository} limit 1`),
        (rows) => rows.length > 0,
      ),
    remove: (org: string, id: string, repository: string) =>
      run(sql`delete from initiative_repositories
      where ${initiativeRepositoryScope(org, id)} and repository = ${repository}`).pipe(
        Effect.asVoid,
      ),
    set: (org: string, id: string, repository: string, enabled: boolean) =>
      Effect.gen(function* () {
        yield* run(sql`insert into initiative_repositories
          (organisation_id, initiative_id, repository, fleet_checkout_enabled)
          values (${org}, ${id}, ${repository}, case when ${enabled ? 1 : 0} = 1 then true else false end)
          on conflict (organisation_id, initiative_id, repository) do update set fleet_checkout_enabled = excluded.fleet_checkout_enabled`);
        yield* run(bumpLinkedProjectVersions(org, sql`${id}`, [repository]));
      }),
  };
}
