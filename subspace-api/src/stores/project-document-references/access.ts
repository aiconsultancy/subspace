import { inArray, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { problem } from "../../problems";
import type * as postgres from "../../schema";
import { isUuid } from "../../validation";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { DocumentHome, DocumentRow } from "./contract";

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

export function documentHome(
  document: Pick<DocumentRow, "homeProjectId" | "homeInitiativeId">,
): DocumentHome | null {
  if (document.homeProjectId) return { kind: "project", id: document.homeProjectId };
  if (document.homeInitiativeId) return { kind: "initiative", id: document.homeInitiativeId };
  return null;
}

/**
 * Every column that places a document. An older API version decides access by the source projects,
 * so they always change with the home: only a project home has one.
 */
export function newDocumentHome({ kind, id }: DocumentHome) {
  return {
    homeProjectId: kind === "project" ? id : null,
    homeInitiativeId: kind === "initiative" ? id : null,
    sourceProjectIds: kind === "project" ? [id] : [],
  };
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
      return yield* Effect.fail(
        problem(403, "An organisation admin must give this document a home before it can change."),
      );
    yield* Effect.forEach(projects, require.project, { discard: true });
  });
}
