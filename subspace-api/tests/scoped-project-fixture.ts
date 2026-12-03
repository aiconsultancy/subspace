import { sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";

/** Place one fixture project in a scoped initiative with a non-lead contributor. */
export function scopeProjectForContributor<E>(
  run: (statement: SQL) => Effect.Effect<unknown, E>,
  fixture: { organisationId: string; projectId: string; ownerId: string; contributorId: string },
) {
  const { organisationId, projectId, ownerId, contributorId } = fixture;
  const initiativeId = crypto.randomUUID();
  return Effect.forEach(
    [
      sql`update organisations set initiative_access_mode = 'scoped' where id = ${organisationId}`,
      sql`insert into initiatives (id, organisation_id, owner_id, name)
          values (${initiativeId}, ${organisationId}, ${ownerId}, 'Scoped fixture')`,
      sql`insert into initiative_memberships (organisation_id, initiative_id, user_id, role)
          values (${organisationId}, ${initiativeId}, ${contributorId}, 'contributor')`,
      sql`update projects set initiative_id = ${initiativeId}
          where organisation_id = ${organisationId} and id = ${projectId}`,
    ],
    run,
    { discard: true },
  );
}
