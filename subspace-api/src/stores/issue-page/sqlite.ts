import { and, eq, sql, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { cycles, issues, projects, states } from "../../db/sqlite-schema";
import { issueDueOrderSqlite } from "../../issue-order";
import type { savedIssueFields } from "../issue-detail/write-reply";
import { issueJoins } from "../issue-list/query";
import {
  finishIssuePage,
  issuePagePosition,
  issueSortFields,
  issueOrderKeys,
  type IssueScope,
} from "./cursor";

const keys = issueOrderKeys(
  issues,
  issueDueOrderSqlite(issues.dueDate),
  issues.createdAt,
  (column) => sql`(-${column})`,
);

export function issueJoinsSqlite(organisationId: string) {
  return issueJoins({ issues, projects, states, cycles }, organisationId);
}

export function joinedIssuesSqlite<Fields extends Partial<ReturnType<typeof savedIssueFields>>>(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
  fields: Fields,
) {
  const joins = issueJoinsSqlite(organisationId);
  return db
    .select({ issue: issues, project: projects, state: states, cycle: cycles, ...fields })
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
  limit = 50,
  cursor?: string,
) {
  return Effect.gen(function* () {
    const scoped = and(eq(issues.organisationId, organisationId), where);
    const position = yield* issuePagePosition(scope, cursor, (id) =>
      joinedIssuesSqlite(db, organisationId, {}).where(
        and(scoped, eq(issues.id, id.toLowerCase())),
      ),
    );
    const columns = [...issueSortFields(scope).map((field) => keys[field]), issues.id];
    const after = position
      ? sql`(${sql.join(columns, sql`, `)}) > (${sql.join(
          [...position.numbers, position.id.toLowerCase()].map((value) => sql`${value}`),
          sql`, `,
        )})`
      : undefined;
    const selected = yield* joinedIssuesSqlite(db, organisationId, {})
      .where(and(scoped, after))
      .orderBy(...columns)
      .limit(limit + 1);
    return finishIssuePage(selected, scope, limit);
  });
}
