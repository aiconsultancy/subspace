import type { InitiativePolicy } from "../initiative-access/policy";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { projectProgressQuery, type ProgressRow } from "./query";
import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { GroupQuery, IssueQuery } from "../../issue-contract";
import type { IssueFilter } from "../../issue-filter";
import { byKey } from "../../paging";

import { issueCursorScope } from "../issue-page/cursor";
import { issueJoinsSqlite, issuePageSqlite } from "../issue-page/sqlite";
import { invalidParentSqlite } from "../issue-parent/sqlite";
import { issueSnapshotSqlite } from "../issue-snapshot/sqlite";
import { issueDto } from "../issue-summary/summary";
import { issueConditionsSqlite } from "./filter";
import { groupFilters, boundedIssueCount } from "./query";
import { readIssueSqlite, resolveParentSqlite } from "./references";

const terminalStateTypes: ReadonlySet<string> = new Set(["completed", "canceled", "duplicate"]);

const stateOrder = (state: typeof sqlite.states.$inferSelect) =>
  `${sqlite.stateTypes.indexOf(state.type)}:${String(state.position).padStart(8, "0")}`;

/** The policy must belong to the transaction's snapshot. */
export function countIssuesSqliteInTx(
  tx: Pick<SqliteDatabase, "all" | "select">,
  member: Member,
  filters: IssueFilter,
  policy: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    const parent = yield* resolveParentSqlite(tx, member, policy, filters.parent);
    const { where } = yield* issueConditionsSqlite(tx, member, policy, filters, parent);
    const [row] = yield* tx.all<{ count: number }>(
      boundedIssueCount(sqlite, member.organisationId, where),
    );
    return row!.count;
  });
}

export function countIssuesSqlite(db: SqliteDatabase, member: Member, filters: IssueFilter) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.flatMap(sqliteInitiativeAuthorisation(tx).scoped(member), (policy) =>
        countIssuesSqliteInTx(tx, member, filters, policy),
      ),
    ),
  );
}

/** Loads the caller's access once; the rest of the read, in the same snapshot, reuses `policy`. */
function listConditions(
  tx: Pick<SqliteDatabase, "select">,
  member: Member,
  filters: IssueFilter,
  parentFor?: string,
) {
  return Effect.gen(function* () {
    const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
    const parent = yield* resolveParentSqlite(tx, member, policy, filters.parent);
    const { where, project } = yield* issueConditionsSqlite(
      tx,
      member,
      policy,
      parentFor ? { ...filters, includeArchived: false } : filters,
      parent,
    );
    if (!parentFor) return { where, project, policy };
    const movingId =
      parentFor === "new" ? undefined : (yield* readIssueSqlite(tx, member, policy, parentFor)).id;
    return {
      project,
      policy,
      where: and(
        where,
        sql`not ${invalidParentSqlite(member.organisationId, sqlite.issues.id, movingId)}`,
      ),
    };
  });
}

export function listIssuesSqlite(
  db: SqliteDatabase,
  member: Member,
  query: typeof IssueQuery.Type,
) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const { cursor, limit, parentFor, ...filters } = query;
        const organisationId = member.organisationId;
        const { where, policy } = yield* listConditions(tx, member, filters, parentFor);
        const result = yield* issuePageSqlite(
          tx,
          organisationId,
          where,
          issueCursorScope(member, filters, parentFor),
          limit,
          cursor,
        );
        const snapshot = yield* issueSnapshotSqlite(tx, member, result.items, undefined, policy);
        return { ...result, items: result.items.map((row) => issueDto(row, snapshot)) };
      }),
    ),
  );
}

export function groupIssuesSqlite(
  db: SqliteDatabase,
  member: Member,
  query: typeof GroupQuery.Type,
) {
  return Effect.gen(function* () {
    const { groupBy, limitPerGroup, parentFor } = query;
    const filters = yield* groupFilters(query);
    return yield* sqliteReadSnapshot(
      db.transaction((tx) =>
        Effect.gen(function* () {
          const organisationId = member.organisationId;
          const { where, project, policy } = yield* listConditions(tx, member, filters, parentFor);
          const scopedProject = groupBy === "state" ? project : null;
          const dimension = scopedProject ? sqlite.states.id : sqlite.states.type;
          const joins = issueJoinsSqlite(organisationId);
          const counts = yield* tx
            .select({ group: dimension, count: sql<number>`count(*)` })
            .from(sqlite.issues)
            .innerJoin(sqlite.projects, joins.project)
            .innerJoin(sqlite.states, joins.state)
            .leftJoin(sqlite.cycles, joins.cycle)
            .where(where)
            .groupBy(dimension);
          const countsByGroup = new Map(counts.map(({ group, count }) => [group, count]));
          const scopedStates = scopedProject
            ? (yield* tx
                .select()
                .from(sqlite.states)
                .where(
                  and(
                    eq(sqlite.states.organisationId, organisationId),
                    eq(sqlite.states.projectId, scopedProject.id),
                  ),
                )).sort(byKey(stateOrder))
            : [];
          const groups = scopedProject
            ? scopedStates.map((state) => ({ stateId: state.id, stateType: state.type }))
            : sqlite.stateTypes.map((stateType) => ({ stateId: null, stateType }));
          const pages = yield* Effect.forEach(groups, ({ stateId, stateType }) =>
            Effect.gen(function* () {
              const count = countsByGroup.get(stateId ?? stateType) ?? 0;
              if (count === 0 || limitPerGroup === 0 || terminalStateTypes.has(stateType))
                return { stateId, stateType, count, items: [], nextCursor: null };
              const continuation = stateId
                ? { ...filters, state: undefined, stateId }
                : { ...filters, stateType: [stateType] };
              const result = yield* issuePageSqlite(
                tx,
                organisationId,
                and(
                  where,
                  stateId ? eq(sqlite.states.id, stateId) : eq(sqlite.states.type, stateType),
                ),
                issueCursorScope(member, continuation, parentFor),
                limitPerGroup ?? 25,
              );
              return { stateId, stateType, count, ...result };
            }),
          );
          const snapshot = yield* issueSnapshotSqlite(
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
      ),
    );
  });
}

export function projectProgressSqlite(db: SqliteDatabase, member: Member, keys: readonly string[]) {
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      Effect.gen(function* () {
        const policy = yield* sqliteInitiativeAuthorisation(tx).scoped(member);
        const items = yield* tx.all<ProgressRow>(
          projectProgressQuery(sqlite, member, policy, keys),
        );
        return { items };
      }),
    ),
  );
}
