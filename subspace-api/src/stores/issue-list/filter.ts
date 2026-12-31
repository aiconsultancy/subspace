import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { sqliteLiteralSearch } from "../../db/literal-search";
import * as sqlite from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { IssueFilter } from "../../issue-filter";
import { waitingForInitiative } from "../../initiative-policy";
import { readProjectSqlite } from "../../projects";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { issueWhere, namedCycles } from "./query";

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
    const named = namedCycles(
      { tables: sqlite, calendar: alias(sqlite.cycles, "calendar") },
      member.organisationId,
      filters.cycle,
      project?.id,
    );
    const cycles = named
      ? yield* db.select({ id: sqlite.cycles.id }).from(sqlite.cycles).where(named)
      : [];
    return {
      project,
      where: issueWhere(
        {
          tables: sqlite,
          stateName: sqlite.states.nameKey,
          search: sqliteLiteralSearch,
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
        cycles.map(({ id }) => id),
        project?.id,
        parent,
      ),
    };
  });
}
