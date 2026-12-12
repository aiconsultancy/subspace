import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { sqliteComparisonKey } from "../../db/sqlite-lowercase";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { IssueFilter } from "../../issue-filter";
import { waitingForInitiative } from "../../initiative-policy";
import { readProjectSqlite } from "../../projects";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { issueWhere } from "./query";

type Reader = Pick<SqliteDatabase, "select">;

/** The project and WHERE clause of an issue list, as the PostgreSQL `issueConditions` builds them. */
export function issueConditionsSqlite(
  db: Reader,
  member: Member,
  filters: IssueFilter,
  parent?: string,
) {
  return Effect.gen(function* () {
    const policy = yield* sqliteInitiativeAuthorisation(db).scoped(member);
    const project = filters.project
      ? (yield* readProjectSqlite(db, member, filters.project)).project
      : null;
    if (!project && policy?.waiting) return yield* Effect.fail(waitingForInitiative());
    return {
      project,
      where: issueWhere(
        {
          tables: sqlite,
          calendar: alias(sqlite.cycles, "calendar"),
          // Wrap the column to compare unencoded text rather than binding through the UUID codec.
          textId: (column) => sql`${column}`,
          cycleNumber: sql`cast(${sqlite.cycles.number} as text)`,
          stateName: sqlite.states.nameKey,
          search: (q) => {
            const needle = sqliteComparisonKey(q);
            return (column) => sql`instr(${column}, ${needle}) > 0`;
          },
          searchColumns: [
            sql`lower(${sqlite.issues.identifier})`,
            sqlite.issues.titleKey,
            sqlite.issues.summaryKey,
            sqlite.issues.descriptionKey,
          ],
          // Only native UUID comparisons fold IDs; UUID-as-text filters remain case-sensitive.
          nativeId: (id) => id.toLowerCase(),
        },
        member,
        policy,
        filters,
        project?.id,
        parent,
      ),
    };
  });
}
