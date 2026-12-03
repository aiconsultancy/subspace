import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { issues, projects } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { visibleProjectFilter } from "../initiative-access/query";
import { joinedIssuesSqlite } from "../issue-page/sqlite";
import { issueSnapshotSqlite } from "../issue-snapshot/sqlite";
import { issueSummariesInOrder } from "./summary";

type SqliteReader = Parameters<typeof issueSnapshotSqlite>[0];

/** Resolve the selected issue summaries inside the caller's existing SQLite snapshot. */
export function issueRowsByIdSqlite(db: SqliteReader, member: Member, ids: readonly string[]) {
  return Effect.gen(function* () {
    if (!ids.length) return [];
    const org = member.organisationId;
    // Match PostgreSQL's UUID comparison at the query and preserve the JS comparison at the DTO.
    const keys = [...new Set(ids.map((id) => id.toLowerCase()))];
    const policy = yield* sqliteInitiativeAuthorisation(db).scoped(member);
    const visible = visibleProjectFilter(policy, projects.initiativeId);
    const rows: Effect.Success<ReturnType<typeof joinedIssuesSqlite>> = [];
    const batchSize = 400;
    for (let start = 0; start < keys.length; start += batchSize) {
      const batch = yield* joinedIssuesSqlite(db, org).where(
        and(
          eq(issues.organisationId, org),
          visible,
          inArray(issues.id, keys.slice(start, start + batchSize)),
        ),
      );
      rows.push(...batch);
    }
    const snapshot = yield* issueSnapshotSqlite(db, member, rows);
    return issueSummariesInOrder(ids, rows, snapshot);
  });
}
