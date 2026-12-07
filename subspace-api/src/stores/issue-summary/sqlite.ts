import { and, eq, inArray } from "drizzle-orm";
import { Effect } from "effect";
import { issues, projects } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { visibleProjectFilter } from "../initiative-access/query";
import { joinedIssuesSqlite } from "../issue-page/sqlite";
import { issueSnapshotSqlite } from "../issue-snapshot/sqlite";
import { issueSummariesInOrder } from "./summary";

type SqliteReader = Parameters<typeof issueSnapshotSqlite>[0];

/** A supplied policy must belong to the caller's fixed read snapshot; omit it on other reads. */
export function issueRowsByIdSqlite(
  db: SqliteReader,
  member: Member,
  ids: readonly string[],
  snapshotPolicy?: InitiativePolicy | null,
) {
  return Effect.gen(function* () {
    if (!ids.length) return [];
    const org = member.organisationId;
    // Match PostgreSQL's UUID comparison at the query and preserve the JS comparison at the DTO.
    const keys = [...new Set(ids.map((id) => id.toLowerCase()))];
    const policy =
      snapshotPolicy === undefined
        ? yield* sqliteInitiativeAuthorisation(db).scoped(member)
        : snapshotPolicy;
    const visible = visibleProjectFilter(policy, projects.id, projects.initiativeId);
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
    // Only an explicitly supplied snapshot policy skips the snapshot loader's own policy read.
    const snapshot = yield* issueSnapshotSqlite(db, member, rows, undefined, snapshotPolicy);
    return issueSummariesInOrder(ids, rows, snapshot);
  });
}
