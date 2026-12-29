import { and, asc, eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  initiatives,
  initiativeMemberships,
  initiativeStakeholders,
  users,
} from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { initiativePlacementsSqlite } from "../initiative-placement/sqlite";
import { approvalCandidateQueries } from "./query";
import {
  type ApprovalPlacement,
  type CachedApprovalCandidateReads,
  approvalCandidatesWith,
  validateApprovalApproversWith,
} from "./policy";

type Reader = Pick<SqliteDatabase, "all" | "select">;

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const candidates = approvalCandidateQueries({
  users,
  initiatives,
  initiativeMemberships,
  initiativeStakeholders,
});

/** The SQLite approval reads, in the caller's transaction or read snapshot. */
export function approvalCandidateReadsSqlite(db: Reader, member: Member) {
  const organisationId = canonical(member.organisationId);
  const access = sqliteInitiativeAuthorisation(db);
  let cachedMode: "organisation" | "scoped" | undefined;
  const cachedPlacements = new Map<string, ApprovalPlacement | undefined>();
  let cachedScopedRows: Effect.Success<ReturnType<typeof access.load>>["rows"] | undefined;
  return {
    preloadPlacements: (initiativeIds: readonly string[]) => {
      const missing = [...new Set(initiativeIds.map(canonical))].filter(
        (id) => !cachedPlacements.has(id),
      );
      if (!missing.length) return Effect.void;
      return initiativePlacementsSqlite(db, organisationId, { ids: missing }).pipe(
        Effect.map((rows) => {
          const found = new Map(
            rows.map((row) => [
              canonical(row.id),
              { archived: row.archived, ancestorIds: row.ancestorIds },
            ]),
          );
          for (const id of missing) cachedPlacements.set(id, found.get(id));
        }),
      );
    },
    placement: (initiativeId) => {
      const key = canonical(initiativeId);
      if (cachedPlacements.has(key)) return Effect.succeed(cachedPlacements.get(key));
      return initiativePlacementsSqlite(db, organisationId, { id: key }).pipe(
        Effect.map(([row]) => {
          const value = row && { archived: row.archived, ancestorIds: row.ancestorIds };
          cachedPlacements.set(key, value);
          return value;
        }),
      );
    },
    mode: () =>
      cachedMode !== undefined
        ? Effect.succeed(cachedMode)
        : access.mode(member).pipe(
            Effect.tap((value) =>
              Effect.sync(() => {
                cachedMode = value;
              }),
            ),
          ),
    people: ({ initiativeId, ancestorIds, onlyUserId, administratorsOnly }) =>
      db
        .select()
        .from(users)
        .where(
          and(
            candidates.activeHuman(organisationId),
            onlyUserId ? eq(users.id, canonical(onlyUserId)) : undefined,
            initiativeId
              ? candidates.branchPeople(canonical(initiativeId), ancestorIds.map(canonical))
              : undefined,
            administratorsOnly ? eq(users.role, "admin") : undefined,
          ),
        )
        .orderBy(sql`${users.displayName} collate binary`, asc(users.id)),
    writable: (initiativeId, people, projectId) =>
      Effect.gen(function* () {
        if (!cachedScopedRows) {
          const { rows } = yield* access.load(member, undefined, "scoped");
          cachedScopedRows = rows;
        }
        return yield* access.usersInScope(
          organisationId,
          cachedScopedRows,
          people,
          new Set(projectId ? [] : [canonical(initiativeId)]),
          false,
          true,
          projectId ? [{ id: canonical(projectId), initiativeId: canonical(initiativeId) }] : [],
        );
      }),
  } satisfies CachedApprovalCandidateReads<typeof users.$inferSelect>;
}

export function activeApprovalUserSqlite(db: Reader, member: Member, id: string) {
  return db
    .select({ id: users.id })
    .from(users)
    .where(
      and(candidates.activeHuman(canonical(member.organisationId)), eq(users.id, canonical(id))),
    )
    .pipe(Effect.map((rows) => rows.length > 0));
}

export function approvalCandidatesSqlite(
  db: Reader,
  member: Member,
  initiativeId: string | null,
  onlyUserId?: string,
  projectId?: string,
) {
  return approvalCandidatesWith(
    approvalCandidateReadsSqlite(db, member),
    initiativeId,
    onlyUserId,
    projectId,
  );
}

export function validateApprovalApproversSqlite(
  db: Reader,
  member: Member,
  initiativeId: string | null,
  input: Readonly<Record<string, string>>,
  enabled: ReadonlySet<string>,
  projectId?: string,
) {
  return validateApprovalApproversWith(
    approvalCandidateReadsSqlite(db, member),
    initiativeId,
    input,
    enabled,
    projectId,
  );
}
