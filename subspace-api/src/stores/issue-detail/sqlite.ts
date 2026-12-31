import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import {
  cycles,
  issueAliases,
  issueRelations,
  issueSubscriptions,
  issues,
  projects,
  states,
} from "../../db/sqlite-schema";
import type { RelationQuery } from "../../issue-contract";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../../initiative-policy";
import { cursorAnchor } from "../../paging";
import { problem } from "../../problems";
import { isFrontendWork, readHumanApprovalStatusWith } from "../human-approvals/policy";
import { humanApprovalReadsSqlite } from "../human-approvals/sqlite";
import type { SqliteIssueTransaction } from "../issue-activity/sqlite";
import { readableIssuesSqlite } from "../issue-list/references";
import { issueCursorScope } from "../issue-page/cursor";
import { issueJoinsSqlite, issuePageSqlite, joinedIssuesSqlite } from "../issue-page/sqlite";
import { selectLinkedRelationsSqlite } from "../issue-relations/sqlite";
import { relationFilters } from "../issue-relations/selection";
import { duplicateTarget } from "../issue-relations/query";
import { issueSnapshotSqlite } from "../issue-snapshot/sqlite";
import { issueSummariesInOrder } from "../issue-summary/summary";
import { issueRowsByIdSqlite } from "../issue-summary/sqlite";
import { issueByReference } from "../issue-lookup/query";
import { todoDtosWith } from "../todos/policy";
import { sqliteTodoReadStore } from "../todos/sqlite";
import {
  lookupReadableIssueSqlite,
  sqliteInitiativeAuthorisation,
} from "../initiative-access/sqlite";
import { visibleProjectFilter } from "../initiative-access/query";
import {
  issueDetailDto,
  issueDetailRelationsLimit,
  linkedRelationPage,
  visibleApprovalStatus,
} from "./response";

/**
 * One issue's detail on the caller's transaction, which it does not open. Reads in that
 * transaction see one snapshot and any writes made earlier in it.
 */
export function issueDetailSqlite(tx: SqliteIssueTransaction, member: Member, id: string) {
  return Effect.map(loadDetail(tx, member, id, id), ({ detail }) => detail);
}

function loadDetail(
  tx: SqliteIssueTransaction,
  member: Member,
  reference: string,
  cursorParent?: string,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
    const readable = visibleProjectFilter(policy, projects.id, projects.initiativeId);
    const joins = issueJoinsSqlite(org);
    const [row] = yield* tx
      .select({
        issue: issues,
        project: projects,
        state: states,
        cycle: cycles,
        duplicateId: duplicateTarget({ issueRelations, issues }, org),
        subscription: {
          subscribed: issueSubscriptions.subscribed,
          explicitChoice: issueSubscriptions.explicitChoice,
        },
      })
      .from(issues)
      .innerJoin(projects, joins.project)
      .innerJoin(states, joins.state)
      .leftJoin(cycles, joins.cycle)
      .leftJoin(
        issueSubscriptions,
        and(
          eq(issueSubscriptions.organisationId, org),
          eq(issueSubscriptions.issueId, issues.id),
          eq(issueSubscriptions.userId, member.id),
        ),
      )
      .where(and(issueByReference({ issues, issueAliases }, org, reference), readable));
    if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
    const issue = row.issue;
    const issueId = issue.id;
    const relations = yield* relationPageSqlite(tx, member, policy, issue.id, {
      limit: issueDetailRelationsLimit,
    });
    const linkedIds = [issue.parentId, row.duplicateId, ...relations.ids].filter(
      (target): target is string => Boolean(target),
    );
    const linked = linkedIds.length
      ? yield* joinedIssuesSqlite(tx, org).where(
          and(eq(issues.organisationId, org), readable, inArray(issues.id, linkedIds)),
        )
      : [];
    const filters = { parent: cursorParent ?? issueId, order: "manual" } as const;
    const children = yield* issuePageSqlite(
      tx,
      org,
      and(readable, eq(issues.parentId, issueId), isNull(issues.archivedAt)),
      issueCursorScope(member, filters),
    );
    // Parent and duplicate references only need the joined row. The embedded
    // relations share all other facts with the detail and its children.
    const relationRows = linked.filter(({ issue }) => relations.ids.includes(issue.id));
    const snapshot = yield* issueSnapshotSqlite(
      tx,
      member,
      [row, ...children.items, ...relationRows],
      row,
      policy,
    );
    const todos = sqliteTodoReadStore(tx);
    const detail = issueDetailDto(row, { rows: linked, duplicateId: row.duplicateId }, children, {
      snapshot,
      todos: yield* todoDtosWith(todos, org, yield* todos.rows(org, issueId)),
      relations: relations.page(issueSummariesInOrder(relations.ids, relationRows, snapshot)),
      subscription: row.subscription,
    });
    return { detail, row };
  });
}

export function getIssueSqlite(db: SqliteDatabase, member: Member, reference: string) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const { detail, row } = yield* loadDetail(tx, member, reference);
        const approval =
          row.issue.type === "issue"
            ? yield* readHumanApprovalStatusWith(
                humanApprovalReadsSqlite(tx, member),
                row.issue,
                row.project,
                isFrontendWork(detail.labels),
              )
            : undefined;
        return { ...detail, humanApproval: visibleApprovalStatus(approval) };
      }),
    ),
  );
}

function relationPageSqlite(
  tx: SqliteIssueTransaction,
  member: Member,
  policy: InitiativePolicy | null,
  issueId: string,
  query: typeof RelationQuery.Type,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const filters = relationFilters(query);
    const scope = { org, relations: issueId, ...filters };
    const anchor = yield* cursorAnchor(scope, query.cursor);
    const limit = query.limit ?? 50;
    const linked = yield* selectLinkedRelationsSqlite(tx, {
      ...filters,
      organisationId: org,
      issueId,
      anchor,
      limit: limit + 1,
      visible: readableIssuesSqlite(member, policy),
    });
    return linkedRelationPage(scope, linked, limit);
  });
}

/** One page of an issue's linked issues, read in a deferred snapshot that this function opens. */
export function listRelationsSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: typeof RelationQuery.Type,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
        const issue = yield* lookupReadableIssueSqlite(tx, member, policy, reference);
        if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
        const selected = yield* relationPageSqlite(tx, member, policy, issue.id, query);
        return selected.page(yield* issueRowsByIdSqlite(tx, member, selected.ids, policy));
      }),
    ),
  );
}
