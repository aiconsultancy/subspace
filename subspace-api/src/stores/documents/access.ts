import { and, eq, exists, inArray, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import * as postgres from "../../schema";
import { readableProjectIds } from "../../initiative-policy";
import { readableProjectIdsSqlite } from "../initiative-access/sqlite";
import type { InitiativePolicy } from "../initiative-access/policy";
import type { DocumentHome, DocumentPlace } from "./contract";

type Documents = typeof postgres.documents | typeof sqlite.documents;
type Reader = Pick<Member, "organisationId">;

export const homeKinds = ["project", "initiative"] as const;

export const homeColumns = {
  project: "homeProjectId",
  initiative: "homeInitiativeId",
} as const satisfies Record<DocumentHome["kind"], keyof DocumentPlace>;

/** `legacySources` selects one `project_id` for each recorded source of the document. */
function projectDocumentVisibility(
  documents: Documents,
  legacySources: SQL,
  readableProjects: (member: Reader, policy: InitiativePolicy) => SQL,
) {
  /** Project links never grant access to the document they point to. */
  return (member: Reader, policy: InitiativePolicy | null) => {
    const core = isNull(documents.homeIssueId);
    if (!policy) return core;
    const readable = readableProjects(member, policy);
    return and(
      core,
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

const readableExists =
  (documents: Documents, visible: typeof documentVisibility.postgres) =>
  (member: Reader, policy: InitiativePolicy | null, id: SQLWrapper) =>
    exists(
      sql`(select 1 from ${documents} where ${and(
        eq(documents.organisationId, member.organisationId),
        eq(documents.id, id),
        visible(member, policy),
      )})`,
    );

/** Whether the caller can read the core document that a row of another table names. */
export const readableDocumentExists = {
  postgres: readableExists(postgres.documents, documentVisibility.postgres),
  sqlite: readableExists(sqlite.documents, documentVisibility.sqlite),
};

export function documentHome(document: DocumentPlace): DocumentHome | null {
  for (const kind of homeKinds) {
    const id = document[homeColumns[kind]];
    if (id !== null) return { kind, id };
  }
  return null;
}

const noHome: DocumentPlace = {
  homeProjectId: null,
  homeInitiativeId: null,
  homeIssueId: null,
  sourceProjectIds: [],
};

/** Legacy sources follow the home. Only a project home has one. */
export function newDocumentHome({
  kind,
  id,
}: DocumentHome | { readonly kind: "issue"; readonly id: string }): DocumentPlace {
  switch (kind) {
    case "project":
      return { ...noHome, homeProjectId: id, sourceProjectIds: [id] };
    case "initiative":
      return { ...noHome, homeInitiativeId: id };
    case "issue":
      return { ...noHome, homeIssueId: id };
  }
}
