import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../../db/sqlite";
import {
  initiativeMemberships,
  initiatives,
  initiativeStakeholders,
  users,
} from "../../db/sqlite-schema";
import type { Member } from "../../identity";
import { sqliteInitiativeAuthorisation } from "../initiative-access/sqlite";
import { initiativePlacementsSqlite } from "../initiative-placement/sqlite";
import {
  type ApprovalCandidateReads,
  approvalCandidatesWith,
  validateApprovalApproversWith,
} from "./policy";

type Reader = Pick<SqliteDatabase, "all" | "select">;

// SQLite stores canonical lower-case UUID text; PostgreSQL compares UUIDs without regard to case.
const canonical = (id: string) => id.toLowerCase();

const activeHuman = (organisationId: string) =>
  and(eq(users.organisationId, organisationId), eq(users.active, true), isNull(users.agentRank));

/** The SQLite approval reads, in the caller's transaction or read snapshot. */
export function approvalCandidateReadsSqlite(db: Reader, member: Member) {
  const organisationId = canonical(member.organisationId);
  const access = sqliteInitiativeAuthorisation(db);
  return {
    placement: (initiativeId) =>
      initiativePlacementsSqlite(db, organisationId, { id: canonical(initiativeId) }).pipe(
        Effect.map(([row]) => row && { archived: row.archived, ancestorIds: row.ancestorIds }),
      ),
    mode: () => access.mode(member),
    people: ({ initiativeId, ancestorIds, onlyUserId }) =>
      db
        .select()
        .from(users)
        .where(
          and(
            activeHuman(organisationId),
            onlyUserId ? eq(users.id, canonical(onlyUserId)) : undefined,
            or(
              exists(
                db
                  .select({ one: sql`1` })
                  .from(initiatives)
                  .where(
                    and(
                      eq(initiatives.organisationId, users.organisationId),
                      inArray(initiatives.id, ancestorIds.map(canonical)),
                      eq(initiatives.ownerId, users.id),
                    ),
                  ),
              ),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(initiativeMemberships)
                  .where(
                    and(
                      eq(initiativeMemberships.organisationId, users.organisationId),
                      inArray(initiativeMemberships.initiativeId, ancestorIds.map(canonical)),
                      eq(initiativeMemberships.userId, users.id),
                    ),
                  ),
              ),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(initiativeStakeholders)
                  .where(
                    and(
                      eq(initiativeStakeholders.organisationId, users.organisationId),
                      eq(initiativeStakeholders.initiativeId, canonical(initiativeId)),
                      eq(initiativeStakeholders.userId, users.id),
                    ),
                  ),
              ),
            ),
          ),
        )
        .orderBy(sql`${users.displayName} collate binary`, asc(users.id)),
    writable: (initiativeId, people) =>
      Effect.gen(function* () {
        const { rows } = yield* access.load(member, undefined, "scoped");
        return yield* access.usersInScope(
          organisationId,
          rows,
          people,
          new Set([canonical(initiativeId)]),
          false,
          true,
        );
      }),
  } satisfies ApprovalCandidateReads<typeof users.$inferSelect>;
}

export function activeApprovalUserSqlite(db: Reader, member: Member, id: string) {
  return db
    .select({ id: users.id })
    .from(users)
    .where(and(activeHuman(canonical(member.organisationId)), eq(users.id, canonical(id))))
    .pipe(Effect.map((rows) => rows.length > 0));
}

export function approvalCandidatesSqlite(
  db: Reader,
  member: Member,
  initiativeId: string | null,
  onlyUserId?: string,
) {
  return approvalCandidatesWith(approvalCandidateReadsSqlite(db, member), initiativeId, onlyUserId);
}

export function validateApprovalApproversSqlite(
  db: Reader,
  member: Member,
  initiativeId: string | null,
  input: Readonly<Record<string, string>>,
  enabled: ReadonlySet<string>,
) {
  return validateApprovalApproversWith(
    approvalCandidateReadsSqlite(db, member),
    initiativeId,
    input,
    enabled,
  );
}
