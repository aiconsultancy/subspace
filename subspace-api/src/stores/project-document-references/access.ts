import { inArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import type * as postgres from "../../schema";
import { isUuid } from "../../validation";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { DocumentRow } from "./contract";

type Documents = typeof postgres.projectDocuments | typeof sqlite.projectDocuments;

/** `legacySources` selects one `project_id` for each recorded source of the document. */
export function projectDocumentVisibility(
  documents: Documents,
  legacySources: SQL,
  readableProjects: (member: Member, policy: InitiativePolicy) => SQL,
) {
  /** Project links never grant access to the document they point to. */
  return (member: Member, policy: InitiativePolicy | null) => {
    if (!policy) return undefined;
    const readable = readableProjects(member, policy);
    return sql`
      case
        when ${documents.homeProjectId} is not null then
          ${inArray(documents.homeProjectId, readable)}
        when ${documents.homeInitiativeId} is not null then
          ${inArray(documents.homeInitiativeId, [...policy.grants.keys()])}
        else exists (${legacySources})
          and not exists (
            select 1 from (${legacySources}) as source
            where project_id is null or project_id not in ${readable}
          )
      end
    `;
  };
}

export function newDocumentHome(projectId: string) {
  // Keep the source for older API versions during a rolling upgrade or rollback.
  return { homeProjectId: projectId, sourceProjectIds: [projectId] };
}

/** Fails with the home's own refusal. Without a home, every recorded source must be writable. */
export function requireDocumentHomeWrite<E>(
  document: DocumentRow,
  require: Record<"project" | "initiative", (id: string) => Effect.Effect<unknown, E>>,
) {
  return Effect.gen(function* () {
    if (document.homeInitiativeId) {
      yield* require.initiative(document.homeInitiativeId);
      return;
    }
    const projects = document.homeProjectId ? [document.homeProjectId] : document.sourceProjectIds;
    if (!projects.length || !projects.every(isUuid))
      return yield* Effect.fail(problem(404, "Document not found."));
    yield* Effect.forEach(projects, require.project, { discard: true });
  });
}
