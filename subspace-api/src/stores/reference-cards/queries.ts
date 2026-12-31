import { and, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type * as sqlite from "../../db/sqlite-schema";
import type * as postgres from "../../schema";
import { issueDocumentJoin, issueDocumentVisible } from "../documents/issue-home";
import { currentDocumentRevision } from "../documents/query";

export type IssueCardRow = {
  readonly id: string;
  readonly identifier: string;
  readonly type: (typeof postgres.issues.$inferSelect)["type"];
  readonly title: string;
  readonly summary: string | null;
  readonly stateType: (typeof postgres.stateTypes)[number];
  readonly stateName: string;
  readonly archivedAt: number | string | null;
  readonly lastActivityAt: number | string;
  readonly parentIdentifier: string | null;
  readonly parentTitle: string | null;
  readonly assigneeName: string | null;
  readonly assigneeRank: string | null;
  readonly ownerName: string | null;
  readonly ownerRank: string | null;
};

export type DecisionCardRow = {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly status: (typeof postgres.decisions.$inferSelect)["status"];
  readonly decidedOn: string;
  readonly madeByAgentName: string | null;
  readonly makerName: string | null;
  readonly makerRank: string | null;
  /** The approval target as JSON text. */
  readonly designApproval: string | null;
};

export type DocumentCardRow = {
  readonly reference: string;
  readonly title: string;
  readonly type: (typeof postgres.issueDocuments.$inferSelect)["type"];
  readonly revision: number;
};

/** The projects and issues the reader can see, or null when no initiative scope limits them. */
type Scope = {
  readonly projects: SQL;
  readonly issueExists: (issueId: SQLWrapper) => SQL;
} | null;

/** The chat uploads with these client IDs. `chatUploadCard` decides which the reader sees. */
export const chatUploadsWhere = (
  { uploads }: typeof postgres | typeof sqlite,
  organisationId: string,
  ids: readonly string[],
) =>
  and(
    eq(uploads.organisationId, organisationId),
    inArray(uploads.clientId, ids),
    eq(uploads.kind, "chat"),
  );

/**
 * One statement for each kind of card, whatever the number of references. A record outside the
 * reader's scope gives no row, exactly as one that does not exist.
 */
export function referenceCardQueries(
  schema: typeof postgres | typeof sqlite,
  organisationId: string,
  scope: Scope,
  milliseconds: (time: SQL) => SQL,
) {
  const { decisions, documents, documentRevisions, issueAliases, issueDocuments, issues } = schema;
  const { states, users } = schema;
  const visible = (projectId: SQL) =>
    scope ? sql`and ${projectId} in ${scope.projects}` : sql.empty();
  /** At least one of the lists holds a value. */
  const named = (
    id: SQL,
    ids: readonly string[],
    identifier: SQL,
    identifiers: readonly string[],
  ) =>
    sql`(${sql.join(
      [
        ...(ids.length ? [sql`${id} in ${ids}`] : []),
        ...(identifiers.length ? [sql`${identifier} in ${identifiers}`] : []),
      ],
      sql` or `,
    )})`;
  const documentVisible = scope
    ? issueDocumentVisible(schema, scope.projects, scope.issueExists(documents.homeIssueId))
    : undefined;
  return {
    aliases: (identifiers: readonly string[]) => sql`
      select ${issueAliases.identifier} as identifier, ${issueAliases.issueId} as id
      from ${issueAliases}
      where ${and(eq(issueAliases.organisationId, organisationId), inArray(issueAliases.identifier, identifiers))}
    `,
    issues: (ids: readonly string[], identifiers: readonly string[]) => sql`
      select issue.id as id, issue.identifier as identifier, issue.type as type,
        issue.title as title, issue.summary as summary,
        state.type as "stateType", state.name as "stateName",
        ${milliseconds(sql`issue.archived_at`)} as "archivedAt",
        ${milliseconds(sql`issue.last_activity_at`)} as "lastActivityAt",
        parent.identifier as "parentIdentifier", parent.title as "parentTitle",
        assignee.display_name as "assigneeName", assignee.agent_rank as "assigneeRank",
        owner.display_name as "ownerName", owner.agent_rank as "ownerRank"
      from ${issues} as issue
      join ${states} as state on state.organisation_id = issue.organisation_id
        and state.project_id = issue.project_id and state.id = issue.state_id
      left join ${issues} as parent on parent.organisation_id = issue.organisation_id
        and parent.id = issue.parent_id ${visible(sql`parent.project_id`)}
      left join ${users} as assignee on assignee.organisation_id = issue.organisation_id
        and assignee.id = issue.assignee_id
      left join ${users} as owner on owner.organisation_id = issue.organisation_id
        and owner.id = issue.owner_id
      where issue.organisation_id = ${organisationId}
        and ${named(sql`issue.id`, ids, sql`issue.identifier`, identifiers)}
        ${visible(sql`issue.project_id`)}
    `,
    decisions: (ids: readonly string[], identifiers: readonly string[]) => sql`
      select decision.id as id, decision.identifier as identifier, decision.title as title,
        decision.status as status, cast(decision.decided_on as text) as "decidedOn",
        decision.made_by_agent_name as "madeByAgentName",
        maker.display_name as "makerName", maker.agent_rank as "makerRank",
        decision.choices ->> 'designApproval' as "designApproval"
      from ${decisions} as decision
      left join ${users} as maker on maker.organisation_id = decision.organisation_id
        and maker.id = decision.made_by_user_id
      where decision.organisation_id = ${organisationId}
        and ${named(sql`decision.id`, ids, sql`decision.identifier`, identifiers)}
        ${visible(sql`decision.project_id`)}
    `,
    /** The approval targets, by document and home issue, that the reader can see. */
    approvalTargets: (documentIds: readonly string[]) => sql`
      select ${documents.id} as "documentId", ${documents.homeIssueId} as "issueId"
      from ${documents} join ${issueDocuments} on ${issueDocumentJoin(schema)}
      where ${and(eq(documents.organisationId, organisationId), inArray(documents.id, documentIds), documentVisible)}
    `,
    documents: (references: readonly string[]) => sql`
      select ${issueDocuments.reference} as reference, ${issueDocuments.type} as type,
        ${documentRevisions.title} as title, ${documents.revisionNumber} as revision
      from ${issueDocuments} join ${documents} on ${issueDocumentJoin(schema)}
      join ${documentRevisions} on ${currentDocumentRevision(schema)}
      where ${and(eq(issueDocuments.organisationId, organisationId), inArray(issueDocuments.reference, references), documentVisible)}
    `,
    readableIssues: (ids: readonly string[]) => sql`
      select issue.id as id from ${issues} as issue
      where issue.organisation_id = ${organisationId} and issue.id in ${ids}
        ${visible(sql`issue.project_id`)}
    `,
  };
}
