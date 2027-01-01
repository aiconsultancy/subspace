import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import {
  cycles,
  issueAliases,
  issueLabels,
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
import type {
  AppendSqliteIssueActivity,
  SqliteIssueActivity,
  SqliteIssueTransaction,
} from "../issue-activity/sqlite";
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
import { childrenOf, readSavedIssue, savedIssueFields, type SavedIssueRow } from "./write-reply";

/** Saves an issue under the lock, then replies with the row it saved. Related data may be newer. */
export const issueWriteSqlite = Effect.fnUntraced(function* <A extends { id: string }, E>(
  activity: SqliteIssueActivity,
  member: Member,
  write: (tx: SqliteIssueTransaction, append: AppendSqliteIssueActivity) => Effect.Effect<A, E>,
) {
  const org = member.organisationId;
  const { result, row } = yield* activity.withIssueActivity((tx, append) =>
    Effect.gen(function* () {
      const result = yield* write(tx, append);
      const saved = savedIssueFields(
        { issues, issueLabels, issueRelations },
        org,
        result.id,
        "sqlite",
      );
      const [row] = yield* joinedIssuesSqlite(tx, org, saved).where(
        and(eq(issues.organisationId, org), eq(issues.id, result.id)),
      );
      if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
      return { result, row };
    }),
  );
  const { detail: issue } = yield* readSavedIssue(
    row.issue,
    sqliteReadSnapshot(
      activity.db.transaction((tx) =>
        Effect.gen(function* () {
          const actor = yield* sqliteInitiativeAuthorisation(tx).currentActor(member);
          return yield* loadDetail(tx, actor, result.id, row);
        }),
      ),
    ),
  );
  return { result, issue };
});

function loadDetail(
  tx: SqliteIssueTransaction,
  member: Member,
  reference: string,
  saved?: SavedIssueRow,
) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
    const readable = visibleProjectFilter(policy, projects.id, projects.initiativeId);
    const joins = issueJoinsSqlite(org);
    const [visibleRow] = yield* tx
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
    if (!visibleRow) return yield* Effect.fail(problem(404, "Issue not found."));
    const row = saved ?? visibleRow;
    const { issue, duplicateId } = row;
    const issueId = issue.id;
    const relations = yield* relationPageSqlite(
      tx,
      member,
      policy,
      issue.id,
      {
        limit: issueDetailRelationsLimit,
      },
      saved?.duplicateId,
    );
    const linkedIds = [issue.parentId, duplicateId, ...relations.ids].filter(
      (target): target is string => Boolean(target),
    );
    const linked = linkedIds.length
      ? yield* joinedIssuesSqlite(tx, org).where(
          and(eq(issues.organisationId, org), readable, inArray(issues.id, linkedIds)),
        )
      : [];
    const filters = { parent: issueId, order: "manual" } as const;
    const children = yield* issuePageSqlite(
      tx,
      org,
      and(readable, childrenOf({ issues }, issue), isNull(issues.archivedAt)),
      issueCursorScope(member, filters),
    );
    // Parent and duplicate references only need the joined row. The embedded
    // relations share all other facts with the detail and its children.
    const relationRows = linked.filter(({ issue }) => relations.ids.includes(issue.id));
    const snapshot = yield* issueSnapshotSqlite(
      tx,
      member,
      [visibleRow, ...children.items, ...relationRows],
      row,
      policy,
    );
    const todos = sqliteTodoReadStore(tx);
    const detail = issueDetailDto(row, { rows: linked, duplicateId }, children, {
      snapshot,
      lastActivityAt: visibleRow.issue.lastActivityAt,
      todos: yield* todoDtosWith(todos, org, yield* todos.rows(org, issueId)),
      relations: relations.page(issueSummariesInOrder(relations.ids, relationRows, snapshot)),
      subscription: visibleRow.subscription,
    });
    return { detail, row: visibleRow };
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
  savedDuplicateId?: string | null,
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
      savedDuplicateId,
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
