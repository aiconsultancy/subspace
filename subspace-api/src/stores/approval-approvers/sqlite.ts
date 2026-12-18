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
import { approvalCandidateQueries } from "./query";
import {
  type ApprovalCandidateReads,
  type ApprovalPlacement,
  approvalCandidatesWith,
  buildApprovalPlacements,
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
  let cachedPlacements: Map<string, ApprovalPlacement> | undefined;
  let cachedScopedRows: Effect.Success<ReturnType<typeof access.load>>["rows"] | undefined;
  return {
    placement: (initiativeId) =>
      Effect.gen(function* () {
        if (!cachedPlacements) {
          const all = yield* db
            .select({
              id: initiatives.id,
              parentId: initiatives.parentId,
              archived: initiatives.archived,
            })
            .from(initiatives)
            .where(eq(initiatives.organisationId, organisationId));
          cachedPlacements = buildApprovalPlacements(all);
        }
        return cachedPlacements.get(canonical(initiativeId));
      }),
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
  } satisfies ApprovalCandidateReads<typeof users.$inferSelect>;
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
