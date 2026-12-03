import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import {
  initiativeMode,
  loadInitiativePolicy,
  usersInInitiativeScope,
} from "../../initiative-policy";
import { initiativePlacements } from "../../initiatives";
import type { Member } from "../../identity";
import { initiativeMemberships, initiatives, initiativeStakeholders, users } from "../../schema";
import {
  type ApprovalCandidateReads,
  approvalCandidatesWith,
  validateApprovalApproversWith,
} from "./policy";

type Db = (typeof Database)["Service"];

const activeHuman = (member: Member) =>
  and(
    eq(users.organisationId, member.organisationId),
    eq(users.active, true),
    isNull(users.agentRank),
  );

export function approvalCandidateReadsPostgres(db: Db, member: Member) {
  return {
    placement: (initiativeId) =>
      initiativePlacements(db, member.organisationId, { id: initiativeId }).pipe(
        Effect.map(([row]) => row && { archived: row.archived, ancestorIds: row.ancestorIds }),
      ),
    mode: () => initiativeMode(db, member),
    people: ({ initiativeId, ancestorIds, onlyUserId }) =>
      db
        .select()
        .from(users)
        .where(
          and(
            activeHuman(member),
            onlyUserId ? eq(users.id, onlyUserId) : undefined,
            or(
              exists(
                db
                  .select({ one: sql`1` })
                  .from(initiatives)
                  .where(
                    and(
                      eq(initiatives.organisationId, users.organisationId),
                      inArray(initiatives.id, [...ancestorIds]),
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
                      inArray(initiativeMemberships.initiativeId, [...ancestorIds]),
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
                      eq(initiativeStakeholders.initiativeId, initiativeId),
                      eq(initiativeStakeholders.userId, users.id),
                    ),
                  ),
              ),
            ),
          ),
        )
        .orderBy(asc(users.displayName), asc(users.id)),
    writable: (initiativeId, people) =>
      loadInitiativePolicy(db, member, undefined, "scoped").pipe(
        Effect.flatMap(({ rows }) =>
          usersInInitiativeScope(
            db,
            member.organisationId,
            rows,
            people,
            new Set([initiativeId]),
            false,
            true,
          ),
        ),
      ),
  } satisfies ApprovalCandidateReads<typeof users.$inferSelect>;
}

export function activeApprovalUserPostgres(db: Db, member: Member, id: string) {
  return db
    .select({ id: users.id })
    .from(users)
    .where(and(activeHuman(member), eq(users.id, id)))
    .pipe(Effect.map((rows) => rows.length > 0));
}

export function approvalCandidatesPostgres(
  db: Db,
  member: Member,
  initiativeId: string | null,
  onlyUserId?: string,
) {
  return approvalCandidatesWith(
    approvalCandidateReadsPostgres(db, member),
    initiativeId,
    onlyUserId,
  );
}

export function validateApprovalApproversPostgres(
  db: Db,
  member: Member,
  initiativeId: string | null,
  input: Readonly<Record<string, string>>,
  enabled: ReadonlySet<string>,
) {
  return validateApprovalApproversWith(
    approvalCandidateReadsPostgres(db, member),
    initiativeId,
    input,
    enabled,
  );
}
