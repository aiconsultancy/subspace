import { and, eq, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { cycles, issues, projects, states } from "../../db/sqlite-schema";
import { issueDueOrderSqlite } from "../../issue-order";
import { issueJoins } from "../issue-list/query";
import {
  finishIssuePage,
  issuePagePosition,
  issueSortFields,
  manualRank,
  type IssueScope,
  type IssueOrder,
} from "./cursor";

const keys = {
  projectRank: issues.projectRank,
  subIssueRank: issues.subIssueRank,
  dueDay: issueDueOrderSqlite(issues.dueDate),
  oldest: issues.createdAt,
  priority: sql`coalesce(nullif(${issues.priority}, 0), 5)`,
  createdAt: sql`(-${issues.createdAt})`,
  lastActivityAt: sql`(-${issues.lastActivityAt})`,
};

export function issueJoinsSqlite(organisationId: string) {
  return issueJoins({ issues, projects, states, cycles }, organisationId);
}

export function joinedIssuesSqlite(db: Pick<SqliteDatabase, "select">, organisationId: string) {
  const joins = issueJoinsSqlite(organisationId);
  return db
    .select({ issue: issues, project: projects, state: states, cycle: cycles })
    .from(issues)
    .innerJoin(projects, joins.project)
    .innerJoin(states, joins.state)
    .leftJoin(cycles, joins.cycle);
}

export function issuePageSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  where: SQL | undefined,
  scope: IssueScope,
  order: IssueOrder = "created",
  limit = 50,
  cursor?: string,
) {
  return Effect.gen(function* () {
    const position = yield* issuePagePosition(scope, order, cursor);
    const columns = [...issueSortFields(order, scope).map((field) => keys[field]), issues.id];
    // A compaction may have shifted the anchor. A removed or hidden row keeps its saved key.
    if (position && order === "manual") {
      const [anchor] = yield* joinedIssuesSqlite(db, organisationId).where(
        and(
          eq(issues.organisationId, organisationId),
          where,
          eq(issues.id, position.id.toLowerCase()),
        ),
      );
      const rank = anchor?.issue[manualRank(scope)];
      if (rank != null) position.numbers[0] = rank;
    }
    const after = position
      ? sql`(${sql.join(columns, sql`, `)}) > (${sql.join(
          [...position.numbers, position.id.toLowerCase()].map((value) => sql`${value}`),
          sql`, `,
        )})`
      : undefined;
    const selected = yield* joinedIssuesSqlite(db, organisationId)
      .where(and(eq(issues.organisationId, organisationId), where, after))
      .orderBy(...columns)
      .limit(limit + 1);
    return finishIssuePage(selected, scope, order, limit);
  });
}
