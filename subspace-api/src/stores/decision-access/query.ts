import { and, eq, inArray, isNull, ne, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { approvalTarget } from "../../decision-choices";
import { column } from "../../db/column";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import type { ReadRows } from "../fleet-reads/queries";
import type { ApprovalDocument } from "./policy";
import { Effect } from "effect";

import {
  homeIssueId,
  homeIssueJoin,
  issueDocumentJoin,
  type IssueDocumentTables,
} from "../documents/issue-home";

type ApprovalTargetTables = IssueDocumentTables & Pick<typeof postgres | typeof sqlite, "issues">;

export type AnswerTarget = {
  readonly decisionId: string;
  readonly projectId: string;
  readonly approval: NonNullable<ReturnType<typeof approvalTarget>>;
};

export type ApprovalAnswer = {
  readonly readable: boolean;
  readonly document: ApprovalDocument | undefined;
};

export type ApprovalTargetRef = {
  readonly documentId: string;
  readonly issueId: string;
};

/**
 * Whether a decision asks for a document or design approval, as `approvalTarget` reads `choices`:
 * either field present and not null. `->>` reads a JSON field as text on both pinned engines, so a
 * stored JSON null counts as absent on each, as it does in `approvalTarget`.
 */
export const approvalDecision = (choices: SQLWrapper) =>
  sql`(${choices} ->> 'documentApproval' is not null or ${choices} ->> 'designApproval' is not null)`;

/**
 * The approval target's document and issue, bound to the caller's native columns. Ids must already
 * be in the backend's stored form.
 */
export function approvalTargetQueries<S extends ApprovalTargetTables>(schema: S) {
  const documents = column(schema, "documents");
  const metadata = column(schema, "issueDocuments");
  const issues = column(schema, "issues");
  const scope = (organisationId: string, target: ApprovalTargetRef) =>
    and(
      eq(documents.organisationId, organisationId),
      eq(documents.id, target.documentId),
      eq(documents.homeIssueId, target.issueId),
    );
  const type = { type: column(metadata, "type"), documentTypeId: column(documents, "typeId") };
  const reference = column(metadata, "reference");
  const current = (projectId: string | SQL, revision: number | SQL, kind: SQL) =>
    and(
      kind,
      eq(documents.revisionNumber, revision),
      isNull(documents.archivedAt),
      eq(issues.projectId, projectId),
      isNull(issues.archivedAt),
    );
  return {
    type,
    reference,
    metadataJoin: issueDocumentJoin(schema),
    issueId: homeIssueId(schema),
    issueJoin: homeIssueJoin(schema),
    scope,
    current: (
      organisationId: string,
      projectId: string,
      target: ApprovalTargetRef & { readonly documentRevision: number },
      field: "designApproval" | "documentApproval",
    ) =>
      and(
        scope(organisationId, target),
        current(
          projectId,
          target.documentRevision,
          field === "designApproval" ? eq(metadata.type, "design") : ne(metadata.type, "design"),
        ),
      ),
    answerTargets: (
      read: ReadRows,
      backend: "postgres" | "sqlite",
      organisationId: string,
      requests: readonly AnswerTarget[],
      visible: SQL | undefined,
    ) => {
      const entries = JSON.stringify(
        requests.map(({ decisionId, projectId, approval: { target, field } }) => [
          projectId.toLowerCase(),
          target.documentId.toLowerCase(),
          target.issueId.toLowerCase(),
          target.documentRevision,
          field === "designApproval" ? 1 : 0,
          decisionId,
        ]),
      );
      const postgres = backend === "postgres";
      const entriesTable = postgres
        ? sql`jsonb_array_elements(${entries}::jsonb) as entry(value)`
        : sql`json_each(${entries}) as entry`;
      // Start from the requested targets so SQLite does not scan the organisation's documents.
      const join = postgres ? sql`join` : sql`cross join`;
      const uuid = (value: SQL) => (postgres ? sql`cast(${value} as uuid)` : value);
      const rows = requests.length
        ? read<{
            decisionId: string;
            reference: string;
            type: string;
            documentTypeId: string | null;
            readable: boolean | number;
            current: boolean | number | null;
          }>(sql`
        select entry.value ->> 5 as "decisionId",
          ${reference} as reference, ${type.type} as type, ${type.documentTypeId} as "documentTypeId",
          ${visible ?? sql`true`} as readable,
          (${current(
            uuid(sql`entry.value ->> 0`),
            sql`cast(entry.value ->> 3 as integer)`,
            sql`(${type.type} = 'design') = (cast(entry.value ->> 4 as integer) <> 0)`,
          )}) as current
        from ${entriesTable}
        ${join} ${schema.documents} on ${documents.organisationId} = ${organisationId}
          and ${documents.id} = ${uuid(sql`entry.value ->> 1`)} and ${documents.homeIssueId} = ${uuid(sql`entry.value ->> 2`)}
        ${join} ${schema.issueDocuments} on ${issueDocumentJoin(schema)}
        ${join} ${schema.issues} on ${homeIssueJoin(schema)}`)
        : Effect.succeed([]);
      return rows.pipe(
        Effect.map((rows) => {
          const answers = new Map<string, ApprovalAnswer>(
            requests.map(({ decisionId }) => [
              decisionId,
              { readable: false, document: undefined },
            ]),
          );
          for (const { decisionId, current, readable, ...document } of rows) {
            answers.set(decisionId, {
              readable: Boolean(readable),
              document: current ? document : undefined,
            });
          }
          return answers;
        }),
      );
    },
    visible: (projectIds: SQL, issueVisible: SQL) =>
      and(inArray(metadata.originalProjectId, projectIds), issueVisible),
  };
}
