import { sql, type SQL } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Ref, Uuid } from "../validation";

export const ProjectEvidenceChange = Schema.Struct({ projectKey: Ref });
export const ProjectEvidenceNotice = Schema.Struct({
  organisationId: Uuid,
  projectId: Uuid,
  trackerProjectId: Uuid,
  evidenceProjectKey: Ref,
});

export type EvidenceProject = { projectId: string; projectKey: string };

/** A title or type change can affect every open project with an unarchived child. */
export function notifyTrackerEvidence<E, F>(
  read: (statement: SQL) => Effect.Effect<readonly EvidenceProject[], E>,
  publish: (payload: string) => Effect.Effect<void, F>,
  organisationId: string,
  tracker: { id: string; projectId: string },
) {
  return Effect.gen(function* () {
    const projects = yield* read(sql`
      select distinct p.id as "projectId", p.key as "projectKey"
      from issues i
      join projects p on p.organisation_id = i.organisation_id and p.id = i.project_id
      where i.organisation_id = ${organisationId} and i.parent_id = ${tracker.id}
        and i.project_id <> ${tracker.projectId}
        and i.archived_at is null and p.archived_at is null
    `);
    for (const { projectId, projectKey } of projects) {
      yield* publish(
        JSON.stringify({
          organisationId,
          projectId,
          trackerProjectId: tracker.projectId,
          evidenceProjectKey: projectKey,
        } satisfies typeof ProjectEvidenceNotice.Type),
      );
    }
  });
}
