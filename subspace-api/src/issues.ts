import { and, eq, inArray, isNull, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import { Database } from "./db";
import { onBackend } from "./db/selected";
import { isFrontendWork, readHumanApprovalStatusWith } from "./stores/human-approvals/policy";
import { humanApprovalStorePostgres } from "./stores/human-approvals/postgres";
import { issueByReference } from "./stores/issue-lookup/query";
import type { Member } from "./identity";
import {
  readableProjectIds,
  scopedInitiativePolicy,
  type InitiativePolicy,
  visibleProjectFilter,
} from "./initiative-policy";
import {
  type ActivityQuery,
  type RelationQuery,
  type CommentInput,
  type StatusComment,
  type EditIssue,
  type FleetOfferRequest,
  type GroupQuery,
  type IssueQuery,
  type NewIssue,
} from "./issue-contract";
import { issueConditions, type IssueFilter } from "./issue-filter";
import { issueDueOrder, issueOldestOrder, issueTimeOrder } from "./issue-order";
import { lockInitiativeWrites } from "./organisation-lock";
import { byKey, cursorAnchor } from "./paging";
import { problem } from "./problems";
import {
  comments,
  cycles,
  issueAliases,
  issueLabels,
  issueRelations,
  issueSubscriptions,
  issues,
  projects,
  states,
  stateTypes,
} from "./schema";
import {
  projectProgressQuery,
  type ProgressRow,
  groupFilters,
  boundedIssueCount,
  issueJoins,
} from "./stores/issue-list/query";
import { issueActivityInput } from "./stores/issue-activity/activity";
import { appendPostgresIssueActivity } from "./stores/issue-activity/postgres";
import {
  commentDtoWith,
  type CommentQuery,
  setStatusCommentWith,
  createCommentWith,
  issueTimelineWith,
  listCommentsWith,
} from "./stores/issue-comments/policy";
import { postgresIssueCommentStore } from "./stores/issue-comments/postgres";
import {
  createCommentSqlite,
  issueCommentsSqlite,
  setStatusCommentSqlite,
  issueTimelineSqlite,
} from "./stores/issue-comments/sqlite";
import {
  issueDetailDto,
  issueDetailRelationsLimit,
  linkedRelationPage,
  visibleApprovalStatus,
} from "./stores/issue-detail/response";
import { getIssueSqlite, listRelationsSqlite } from "./stores/issue-detail/sqlite";
import {
  childrenOf,
  readSavedIssue,
  savedIssueFields,
  type SavedIssueRow,
} from "./stores/issue-detail/write-reply";
import {
  clearReadyForAgents,
  editIssueWith,
  setIssueArchivedWith,
} from "./stores/issue-edits/policy";
import { issueEditsPostgres } from "./stores/issue-edits/postgres";
import { fleetOfferWith } from "./stores/issue-edits/fleet-offers";
import {
  editIssueSqlite,
  fleetOfferSqlite,
  setIssueArchivedSqlite,
} from "./stores/issue-edits/sqlite";
import {
  lookupReadableIssuePostgres,
  postgresInitiativeAuthorisation,
} from "./stores/initiative-access/postgres";
import {
  finishIssuePage,
  issueCursorScope,
  issuePagePosition,
  issueSortFields,
  issueOrderKeys,
  type IssueScope,
} from "./stores/issue-page/cursor";
import { invalidParentPostgres } from "./stores/issue-parent/postgres";
import {
  createIssueWith,
  isTerminalState,
  readyForAgentsAfter,
} from "./stores/issue-create/policy";
import { createIssueSqlite } from "./stores/issue-create/sqlite";
import { issueCreatePostgres } from "./stores/issue-create/postgres";
import {
  projectProgressSqlite,
  groupIssuesSqlite,
  listIssuesSqlite,
} from "./stores/issue-list/sqlite";
import { selectLinkedRelationsPostgres } from "./stores/issue-relations/postgres";
import { relationFilters } from "./stores/issue-relations/selection";
import { duplicateTarget } from "./stores/issue-relations/query";
import { issueSnapshotPostgres } from "./stores/issue-snapshot/postgres";
import { issueDto, issueSummariesInOrder } from "./stores/issue-summary/summary";
import { refreshTrackerStates, datesForState } from "./stores/tracker-refresh/policy";
import { postgresTrackerRefreshStore } from "./stores/tracker-refresh/postgres";
import { todoDtos, todoRows } from "./todo-model";

type Db = (typeof Database)["Service"];

const inOrg = (member: Pick<Member, "organisationId">) =>
  eq(issues.organisationId, member.organisationId);
const readableIssue = (
  db: Db,
  member: Member,
  policy: InitiativePolicy | null,
  reference: string,
) =>
  Effect.gen(function* () {
    const row = yield* lookupReadableIssuePostgres(db, member, policy, reference);
    if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
    return row;
  });

export const readIssue = (db: Db, member: Member, reference: string) =>
  Effect.flatMap(scopedInitiativePolicy(db, member), (policy) =>
    readableIssue(db, member, policy, reference),
  );

function joinedIssues<Fields extends Record<string, SQL> = Record<never, SQL>>(
  db: Db,
  org: string,
  fields = {} as Fields,
) {
  const joins = issueJoins({ issues, projects, states, cycles }, org);
  return db
    .select({ issue: issues, project: projects, state: states, cycle: cycles, ...fields })
    .from(issues)
    .innerJoin(projects, joins.project)
    .innerJoin(states, joins.state)
    .leftJoin(cycles, joins.cycle);
}

/** Saves an issue under the lock, then replies with the row it saved. Related data may be newer. */
export const issueWritePostgres = Effect.fnUntraced(function* <A extends { id: string }, E>(
  db: Db,
  member: Member,
  write: (tx: Db) => Effect.Effect<A, E>,
) {
  const { result, row } = yield* db.transaction((tx) =>
    Effect.gen(function* () {
      const result = yield* write(tx);
      const org = member.organisationId;
      const saved = savedIssueFields(
        { issues, issueLabels, issueRelations },
        org,
        result.id,
        "postgres",
      );
      const [row] = yield* joinedIssues(tx, org, saved).where(
        and(inOrg(member), eq(issues.id, result.id)),
      );
      if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
      return { result, row };
    }),
  );
  const { detail: issue } = yield* readSavedIssue(
    row.issue,
    db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const actor = yield* postgresInitiativeAuthorisation(tx).currentActor(member);
          return yield* loadDetail(tx, actor, result.id, row);
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    ),
  );
  return { result, issue };
});

const lockedIssueReply = <E>(db: Db, member: Member, write: (tx: Db) => Effect.Effect<string, E>) =>
  issueWritePostgres(db, member, (tx) =>
    lockIssues(tx, member).pipe(
      Effect.andThen(write(tx)),
      Effect.map((id) => ({ id })),
    ),
  ).pipe(Effect.map(({ issue }) => issue));

function loadDetail(db: Db, member: Member, reference: string, saved?: SavedIssueRow) {
  return Effect.gen(function* () {
    const org = member.organisationId;
    const policy = yield* scopedInitiativePolicy(db, member);
    const readable = visibleProjectFilter(policy, projects.id, projects.initiativeId);
    const joins = issueJoins({ issues, projects, states, cycles }, org);
    const [visibleRow] = yield* db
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
    const id = issue.id;
    const relations = yield* relationPagePostgres(
      db,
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
      ? yield* joinedIssues(db, org).where(
          and(inOrg(member), readable, inArray(issues.id, linkedIds)),
        )
      : [];
    const filters = { parent: id, order: "manual" } as const;
    const result = yield* issuePage(
      db,
      and(inOrg(member), readable, childrenOf({ issues }, issue), isNull(issues.archivedAt)),
      issueCursorScope(member, filters),
    );
    // Parent and duplicate references only need the joined row. The embedded
    // relations share all other facts with the detail and its children.
    const relationRows = linked.filter(({ issue }) => relations.ids.includes(issue.id));
    const snapshot = yield* issueSnapshotPostgres(
      db,
      member,
      [visibleRow, ...result.items, ...relationRows],
      row,
      policy,
    );
    const detail = issueDetailDto(row, { rows: linked, duplicateId }, result, {
      snapshot,
      lastActivityAt: visibleRow.issue.lastActivityAt,
      todos: yield* todoDtos(db, member, yield* todoRows(db, member, issue.id)),
      relations: relations.page(issueSummariesInOrder(relations.ids, relationRows, snapshot)),
      subscription: visibleRow.subscription,
    });
    return { detail, row: visibleRow };
  });
}

/** A supplied policy must belong to the caller's fixed read snapshot; omit it on other reads. */
export function issueRowsById(
  db: Db,
  member: Member,
  ids: readonly string[],
  snapshotPolicy?: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    if (!ids.length) return [];
    const policy =
      snapshotPolicy === undefined ? yield* scopedInitiativePolicy(db, member) : snapshotPolicy;
    const rows = yield* joinedIssues(db, member.organisationId).where(
      and(
        inOrg(member),
        visibleProjectFilter(policy, projects.id, projects.initiativeId),
        inArray(issues.id, ids),
      ),
    );
    const snapshot = yield* issueSnapshotPostgres(db, member, rows, undefined, policy);
    return issueSummariesInOrder(ids, rows, snapshot);
  });
}

export const getIssue = (member: Member, reference: string) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const { detail, row } = yield* loadDetail(tx, member, reference);
            const approval =
              row.issue.type === "issue"
                ? yield* readHumanApprovalStatusWith(
                    humanApprovalStorePostgres(tx, member),
                    row.issue,
                    row.project,
                    isFrontendWork(detail.labels),
                  )
                : undefined;
            return { ...detail, humanApproval: visibleApprovalStatus(approval) };
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) => getIssueSqlite(db, member, reference),
  });

const orderKeys = issueOrderKeys(
  issues,
  issueDueOrder(issues.dueDate),
  issueOldestOrder(issues.createdAt),
  issueTimeOrder,
);

function issuePage(db: Db, where: SQL | undefined, scope: IssueScope, limit = 50, cursor?: string) {
  return Effect.gen(function* () {
    const position = yield* issuePagePosition(scope, cursor, (id) =>
      joinedIssues(db, scope.org).where(and(where, eq(issues.id, id))),
    );
    const keys = [...issueSortFields(scope).map((field) => orderKeys[field]), issues.id];
    const after = position
      ? sql`(${sql.join(keys, sql`, `)}) > (${sql.join(
          [...position.numbers.map((value) => sql`${value}::bigint`), sql`${position.id}::uuid`],
          sql`, `,
        )})`
      : undefined;
    const selected = yield* joinedIssues(db, scope.org)
      .where(and(where, after))
      .orderBy(...keys)
      .limit(limit + 1);
    return finishIssuePage(selected, scope, limit);
  });
}

const resolveParent = (db: Db, member: Member, policy: InitiativePolicy | null, parent?: string) =>
  parent && parent !== "none"
    ? Effect.map(readableIssue(db, member, policy, parent), (row) => row.id)
    : Effect.succeed(parent);

/** Loads the caller's access once; the rest of the read, in the same snapshot, reuses `policy`. */
function listConditions(tx: Db, member: Member, filters: IssueFilter, parentFor?: string) {
  return Effect.gen(function* () {
    const policy = yield* scopedInitiativePolicy(tx, member);
    const parent = yield* resolveParent(tx, member, policy, filters.parent);
    const { where, project } = yield* issueConditions(
      tx,
      member,
      policy,
      parentFor ? { ...filters, includeArchived: false } : filters,
      parent,
    );
    if (!parentFor) return { where, project, policy };
    const movingId =
      parentFor === "new" ? undefined : (yield* readableIssue(tx, member, policy, parentFor)).id;
    return {
      project,
      policy,
      where: and(
        where,
        sql`not ${invalidParentPostgres(member.organisationId, issues.id, movingId)}`,
      ),
    };
  });
}

export const listIssuesPostgres = (db: Db, member: Member, query: typeof IssueQuery.Type) =>
  Effect.gen(function* () {
    const { cursor, limit, parentFor, ...filters } = query;
    return yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const { where, policy } = yield* listConditions(tx, member, filters, parentFor);
          const result = yield* issuePage(
            tx,
            where,
            issueCursorScope(member, filters, parentFor),
            limit,
            cursor,
          );
          const snapshot = yield* issueSnapshotPostgres(
            tx,
            member,
            result.items,
            undefined,
            policy,
          );
          return { ...result, items: result.items.map((row) => issueDto(row, snapshot)) };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });

/** The policy must belong to the transaction's snapshot. */
export const countIssuesPostgresInTx = (
  tx: Db,
  member: Member,
  filters: IssueFilter,
  policy: InitiativePolicy | null,
) =>
  Effect.gen(function* () {
    const parent = yield* resolveParent(tx, member, policy, filters.parent);
    const { where } = yield* issueConditions(tx, member, policy, filters, parent);
    const [row] = yield* tx.execute<{ count: number }>(
      boundedIssueCount({ issues, projects, states, cycles }, member.organisationId, where),
      "objects",
    );
    return row!.count;
  });

export const countIssuesPostgres = (db: Db, member: Member, filters: IssueFilter) =>
  db.transaction(
    (tx) =>
      Effect.flatMap(scopedInitiativePolicy(tx, member), (policy) =>
        countIssuesPostgresInTx(tx, member, filters, policy),
      ),
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );

export const listIssues = (member: Member, query: typeof IssueQuery.Type) =>
  onBackend({
    postgres: (db) => listIssuesPostgres(db, member, query),
    sqlite: ({ db }) => listIssuesSqlite(db, member, query),
  });

export const memberQueue = (member: Member, query: { limit?: number; cursor?: string }) =>
  listIssues(member, {
    ...query,
    assignee: ["me"],
    stateType: ["triage", "backlog", "unstarted", "started"],
    order: "priority",
  });

const groupIssuesPostgres = (db: Db, member: Member, query: typeof GroupQuery.Type) =>
  Effect.gen(function* () {
    const { groupBy, limitPerGroup, parentFor } = query;
    const filters = yield* groupFilters(query);
    return yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          const org = member.organisationId;
          const { where, project, policy } = yield* listConditions(tx, member, filters, parentFor);
          const scopedProject = groupBy === "state" ? project : null;
          const dimension = scopedProject ? states.id : states.type;
          const joins = issueJoins({ issues, projects, states, cycles }, org);
          const counts = yield* tx
            .select({ group: dimension, count: sql<number>`count(*)::int` })
            .from(issues)
            .innerJoin(projects, joins.project)
            .innerJoin(states, joins.state)
            .where(where)
            .groupBy(dimension);
          const countsByGroup = new Map(counts.map(({ group, count }) => [group, count]));
          const scopedStates = scopedProject
            ? (yield* tx
                .select()
                .from(states)
                .where(
                  and(
                    eq(states.organisationId, member.organisationId),
                    eq(states.projectId, scopedProject.id),
                  ),
                )).sort(
                byKey(
                  (state) =>
                    `${stateTypes.indexOf(state.type)}:${String(state.position).padStart(8, "0")}`,
                ),
              )
            : [];
          const groups = scopedProject
            ? scopedStates.map((state) => ({ stateId: state.id, stateType: state.type }))
            : stateTypes.map((stateType) => ({ stateId: null, stateType }));
          const pages = yield* Effect.forEach(groups, ({ stateId, stateType }) =>
            Effect.gen(function* () {
              const count = countsByGroup.get(stateId ?? stateType) ?? 0;
              if (
                count === 0 ||
                limitPerGroup === 0 ||
                ["completed", "canceled", "duplicate"].includes(stateType)
              ) {
                return { stateId, stateType, count, items: [], nextCursor: null };
              }
              const continuation = stateId
                ? { ...filters, state: undefined, stateId }
                : { ...filters, stateType: [stateType] };
              const result = yield* issuePage(
                tx,
                and(where, stateId ? eq(states.id, stateId) : eq(states.type, stateType)),
                issueCursorScope(member, continuation, parentFor),
                limitPerGroup ?? 25,
              );
              return { stateId, stateType, count, ...result };
            }),
          );
          const snapshot = yield* issueSnapshotPostgres(
            tx,
            member,
            pages.flatMap(({ items }) => items),
            undefined,
            policy,
          );
          return {
            groupBy,
            groups: pages.map((entry) => ({
              ...entry,
              items: entry.items.map((row) => issueDto(row, snapshot)),
            })),
          };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });

export const groupIssues = (member: Member, query: typeof GroupQuery.Type) =>
  onBackend({
    postgres: (db) => groupIssuesPostgres(db, member, query),
    sqlite: ({ db }) => groupIssuesSqlite(db, member, query),
  });

export { clearReadyForAgents, isTerminalState, readyForAgentsAfter };

export const addActivity = (
  db: Db,
  member: Pick<Member, "organisationId" | "source" | "relayedCrew"> & { id: string | null },
  issueId: string,
  kind: string,
  data: Record<string, unknown> = {},
) => appendPostgresIssueActivity(db, issueActivityInput(member, issueId, kind, data));

export { datesForState };

export const createIssue = (
  member: Member,
  payload: typeof NewIssue.Type,
  idempotencyKey?: string,
) =>
  onBackend({
    postgres: (db) =>
      lockedIssueReply(db, member, (tx) =>
        createIssueWith(issueCreatePostgres(tx, member), member, payload, idempotencyKey),
      ),
    sqlite: (activity) => createIssueSqlite(activity, member, payload, idempotencyKey),
  });

export const editIssue = (
  member: Member,
  reference: string,
  payload: typeof EditIssue.Type,
  fleetOfferId?: string,
) =>
  onBackend({
    postgres: (db) =>
      lockedIssueReply(db, member, (tx) =>
        editIssueWith(issueEditsPostgres(tx, member), member, reference, payload, fleetOfferId),
      ),
    sqlite: (activity) => editIssueSqlite(activity, member, reference, payload, fleetOfferId),
  });

export const fleetOffer = (
  member: Member,
  reference: string,
  request: typeof FleetOfferRequest.Type,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockIssues(tx, member);
          return yield* fleetOfferWith(issueEditsPostgres(tx, member), member, reference, request);
        }),
      ),
    sqlite: (activity) => fleetOfferSqlite(activity, member, reference, request),
  });

export { commentKey } from "./stores/issue-comments/policy";

export function commentDto(
  db: Db,
  member: Member,
  row: typeof comments.$inferSelect,
  author: Member,
  replies: number,
) {
  return commentDtoWith(postgresIssueCommentStore(db, member), row, author, replies);
}

export const issueComments = (
  member: Member,
  reference: string,
  query: CommentQuery,
  root?: string,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          listCommentsWith(postgresIssueCommentStore(tx, member), member, reference, query, root),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) => issueCommentsSqlite(db, member, reference, query, root),
  });

export const setStatusComment = (
  member: Member,
  reference: string,
  payload: typeof StatusComment.Type,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        setStatusCommentWith(postgresIssueCommentStore(tx, member), member, reference, payload),
      ),
    sqlite: (activity) => setStatusCommentSqlite(activity, member, reference, payload),
  });

export const createComment = (
  member: Member,
  reference: string,
  payload: typeof CommentInput.Type,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        createCommentWith(postgresIssueCommentStore(tx, member), member, reference, payload),
      ),
    sqlite: (activity) => createCommentSqlite(activity, member, reference, payload),
  });

export const issueTimeline = (
  member: Member,
  reference: string,
  query: typeof ActivityQuery.Type,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) => issueTimelineWith(postgresIssueCommentStore(tx, member), member, reference, query),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) => issueTimelineSqlite(db, member, reference, query),
  });

export const lockIssues = (db: Db, member: Pick<Member, "organisationId">) =>
  lockInitiativeWrites(db, member.organisationId);

function relationPagePostgres(
  db: Db,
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
    const linked = yield* selectLinkedRelationsPostgres(db, {
      ...filters,
      organisationId: org,
      issueId,
      savedDuplicateId,
      anchor,
      limit: limit + 1,
      visible: policy ? inArray(issues.projectId, readableProjectIds(member, policy)) : undefined,
    });
    return linkedRelationPage(scope, linked, limit);
  });
}

export const listRelations = (
  member: Member,
  reference: string,
  query: typeof RelationQuery.Type,
) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* scopedInitiativePolicy(tx, member);
            const issue = yield* lookupReadableIssuePostgres(tx, member, policy, reference);
            if (!issue) return yield* Effect.fail(problem(404, "Issue not found."));
            const selected = yield* relationPagePostgres(tx, member, policy, issue.id, query);
            return selected.page(yield* issueRowsById(tx, member, selected.ids, policy));
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) => listRelationsSqlite(db, member, reference, query),
  });

export function refreshTrackers(
  db: Db,
  member: Pick<Member, "organisationId" | "source" | "relayedCrew"> & { id: string | null },
  candidates: readonly (string | null)[],
) {
  return refreshTrackerStates(postgresTrackerRefreshStore(db, member), candidates);
}

export const setIssueArchived = (
  member: Member,
  reference: string,
  archive: boolean,
  version?: number,
) =>
  onBackend({
    postgres: (db) =>
      lockedIssueReply(db, member, (tx) =>
        setIssueArchivedWith(issueEditsPostgres(tx, member), member, reference, archive, version),
      ),
    sqlite: (activity) => setIssueArchivedSqlite(activity, member, reference, archive, version),
  });

export const projectProgress = (member: Member, keys: readonly string[]) =>
  onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          Effect.gen(function* () {
            const policy = yield* scopedInitiativePolicy(tx, member);
            const items = yield* tx.execute<ProgressRow>(
              projectProgressQuery({ issues, projects, states, cycles }, member, policy, keys),
              "objects",
            );
            return { items };
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) => projectProgressSqlite(db, member, keys),
  });
