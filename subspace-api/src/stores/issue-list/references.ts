import { inArray, type SQL } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import { issues } from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import type { InitiativePolicy } from "../initiative-access/policy";
import { lookupReadableIssueSqlite, readableProjectIdsSqlite } from "../initiative-access/sqlite";
import { problem } from "../../problems";

type Reader = Pick<SqliteDatabase, "select">;

/** Keeps issues in the caller's readable projects. Undefined when the caller may read every project. */
export function readableIssuesSqlite(
  member: Member,
  policy: InitiativePolicy | null,
): SQL | undefined {
  return policy ? inArray(issues.projectId, readableProjectIdsSqlite(member, policy)) : undefined;
}

/** An issue the caller can read, so an issue in a project outside their scope is not found. */
export function readIssueSqlite(
  db: Reader,
  member: Member,
  policy: InitiativePolicy | null,
  reference: string,
) {
  return Effect.gen(function* () {
    const row = yield* lookupReadableIssueSqlite(db, member, policy, reference);
    if (!row) return yield* Effect.fail(problem(404, "Issue not found."));
    return row;
  });
}

export function resolveParentSqlite(
  db: Reader,
  member: Member,
  policy: InitiativePolicy | null,
  parent?: string,
) {
  return parent && parent !== "none"
    ? Effect.map(readIssueSqlite(db, member, policy, parent), (row) => row.id)
    : Effect.succeed(parent);
}
