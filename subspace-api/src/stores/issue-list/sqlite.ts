import { and, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import { type SqliteDatabase, sqliteReadSnapshot } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { GroupQuery, IssueQuery } from "../../issue-contract";
import type { IssueFilter } from "../../issue-filter";
import { byKey } from "../../paging";
import { problem } from "../../problems";
import { issueCursorScope } from "../issue-page/cursor";
import { issueJoinsSqlite, issuePageSqlite } from "../issue-page/sqlite";
import { invalidParentSqlite } from "../issue-parent/sqlite";
import { issueSnapshotSqlite } from "../issue-snapshot/sqlite";
import { issueDto } from "../issue-summary/summary";
import { issueConditionsSqlite } from "./filter";
import { boundedIssueCount } from "./query";
import { readIssueSqlite, resolveParentSqlite } from "./references";

const terminalStateTypes: ReadonlySet<string> = new Set(["completed", "canceled", "duplicate"]);

const stateOrder = (state: typeof sqlite.states.$inferSelect) =>
  `${sqlite.stateTypes.indexOf(state.type)}:${String(state.position).padStart(8, "0")}`;

export function countIssuesSqliteInTx(
  tx: Pick<SqliteDatabase, "all" | "select">,
  member: Member,
  filters: IssueFilter,
) {
  return Effect.gen(function* () {
    const parent = yield* resolveParentSqlite(tx, member, filters.parent);
    const { where } = yield* issueConditionsSqlite(tx, member, filters, parent);
    const [row] = yield* tx.all<{ count: number }>(
      boundedIssueCount(sqlite, member.organisationId, where),
    );
    return row!.count;
  });
}

export function countIssuesSqlite(db: SqliteDatabase, member: Member, filters: IssueFilter) {
  return sqliteReadSnapshot(db.transaction((tx) => countIssuesSqliteInTx(tx, member, filters)));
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
        const parent = yield* resolveParentSqlite(tx, member, filters.parent);
        const { where } = yield* issueConditionsSqlite(tx, member, filters, parent);
        const movingId =
          parentFor && parentFor !== "new"
            ? (yield* readIssueSqlite(tx, member, parentFor)).id
            : undefined;
        const result = yield* issuePageSqlite(
          tx,
          organisationId,
          and(
            where,
            parentFor
              ? sql`not ${invalidParentSqlite(organisationId, sqlite.issues.id, movingId)}`
              : undefined,
          ),
          issueCursorScope(member, filters, parentFor),
          filters.order,
          limit,
          cursor,
        );
        const snapshot = yield* issueSnapshotSqlite(tx, member, result.items);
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
    const { groupBy, limitPerGroup, ...filters } = query;
    if (groupBy === "state" && !filters.project)
      return yield* Effect.fail(problem(400, "State groups require a project."));
    return yield* sqliteReadSnapshot(
      db.transaction((tx) =>
        Effect.gen(function* () {
          const organisationId = member.organisationId;
          const parent = yield* resolveParentSqlite(tx, member, filters.parent);
          const { where, project } = yield* issueConditionsSqlite(tx, member, filters, parent);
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
                issueCursorScope(member, continuation),
                filters.order,
                limitPerGroup ?? 25,
              );
              return { stateId, stateType, count, ...result };
            }),
          );
          const snapshot = yield* issueSnapshotSqlite(
            tx,
            member,
            pages.flatMap(({ items }) => items),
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
