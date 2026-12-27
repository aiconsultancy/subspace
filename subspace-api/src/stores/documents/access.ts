import { and, inArray, isNull, sql, type SQL } from "drizzle-orm";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import * as postgres from "../../schema";
import { readableProjectIds } from "../../initiative-policy";
import { readableProjectIdsSqlite } from "../initiative-access/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { DocumentHome, DocumentPlace, DocumentRow } from "./contract";

type Documents = typeof postgres.documents | typeof sqlite.documents;

export const isCoreDocument = (documents: Documents) => isNull(documents.homeIssueId);

export const homeColumns = {
  project: "homeProjectId",
  initiative: "homeInitiativeId",
} as const satisfies Record<DocumentHome["kind"], keyof DocumentRow>;

/** `legacySources` selects one `project_id` for each recorded source of the document. */
function projectDocumentVisibility(
  documents: Documents,
  legacySources: SQL,
  readableProjects: (member: Member, policy: InitiativePolicy) => SQL,
) {
  /** Project links never grant access to the document they point to. */
  return (member: Member, policy: InitiativePolicy | null) => {
    if (!policy) return isCoreDocument(documents);
    const readable = readableProjects(member, policy);
    return and(
      isCoreDocument(documents),
      sql`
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
    `,
    );
  };
}

export const documentVisibility = {
  postgres: projectDocumentVisibility(
    postgres.documents,
    sql`select project_id from unnest(${postgres.documents.sourceProjectIds}) as legacy(project_id)`,
    readableProjectIds,
  ),
  sqlite: projectDocumentVisibility(
    sqlite.documents,
    sql`select value as project_id from json_each(${sqlite.documents.sourceProjectIds})`,
    readableProjectIdsSqlite,
  ),
};

export function documentHome(
  document: Pick<DocumentRow, "homeIssueId" | (typeof homeColumns)[DocumentHome["kind"]]>,
): DocumentHome | null {
  if (document.homeIssueId !== null) throw new Error("Expected a core document.");
  for (const kind of Object.keys(homeColumns) as DocumentHome["kind"][]) {
    const id = document[homeColumns[kind]];
    if (id !== null) return { kind, id };
  }
  return null;
}

/** Legacy sources follow the home. Only a project home has one. */
export function newDocumentHome({ kind, id }: DocumentHome): DocumentPlace {
  switch (kind) {
    case "project":
      return { homeProjectId: id, homeInitiativeId: null, sourceProjectIds: [id] };
    case "initiative":
      return { homeProjectId: null, homeInitiativeId: id, sourceProjectIds: [] };
  }
}
