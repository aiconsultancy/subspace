import { inArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { isUuid } from "../../validation";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { DocumentRow, ProjectDocumentReads } from "./contract";

type Documents = typeof postgres.projectDocuments | typeof sqlite.projectDocuments;

/** Project links never grant access to the document they point to. */
export function projectDocumentVisibility(
  documents: Documents,
  sources: SQL,
  sourceId: SQL,
  policy: InitiativePolicy | null,
  readableProjects: () => SQL,
) {
  if (!policy) return undefined;
  const readable = readableProjects();
  return sql`
    case
      when ${documents.homeProjectId} is not null then
        ${inArray(documents.homeProjectId, readable)}
      when ${documents.homeInitiativeId} is not null then
        ${inArray(documents.homeInitiativeId, [...policy.grants.keys()])}
      else exists (select 1 from ${sources})
        and not exists (
          select 1 from ${sources}
          where ${sourceId} is null or ${sourceId} not in ${readable}
        )
    end
  `;
}

export function newDocumentHome(projectId: string) {
  // Keep the source for older API versions during a rolling upgrade or rollback.
  return { homeProjectId: projectId, sourceProjectIds: [projectId] };
}

/** In addition to visibility, editing requires an active home or known, writable legacy sources. */
export function canEditVisibleProjectDocument<A, E>(
  document: DocumentRow,
  hostId: string,
  scope: ProjectDocumentReads["scope"],
  policy: InitiativePolicy | null,
  requireWritableProject: (id: string) => Effect.Effect<A, E>,
) {
  return Effect.gen(function* () {
    if (document.archivedAt) return false;
    if (document.homeInitiativeId) {
      const current = policy ?? (yield* scope({ includeAdministrators: true }));
      if (!current) return true;
      const grant = current.grants.get(document.homeInitiativeId);
      return grant !== undefined && grant.role !== "viewer" && !grant.archived;
    }
    const projects = document.homeProjectId ? [document.homeProjectId] : document.sourceProjectIds;
    if (!projects.length) return false;
    for (const id of projects) {
      if (!isUuid(id)) return false;
      if (id !== hostId) yield* requireWritableProject(id);
    }
    return true;
  });
}
