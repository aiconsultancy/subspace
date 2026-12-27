import { inArray, sql, type SQL } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type * as postgres from "../../schema";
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
