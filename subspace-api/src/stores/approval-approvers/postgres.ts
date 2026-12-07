import { and, asc, eq } from "drizzle-orm";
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
import { approvalCandidateQueries } from "./query";
import {
  type ApprovalCandidateReads,
  approvalCandidatesWith,
  validateApprovalApproversWith,
} from "./policy";

type Db = (typeof Database)["Service"];

const candidates = approvalCandidateQueries({
  users,
  initiatives,
  initiativeMemberships,
  initiativeStakeholders,
});

export function approvalCandidateReadsPostgres(db: Db, member: Member) {
  return {
    placement: (initiativeId) =>
      initiativePlacements(db, member.organisationId, { id: initiativeId }).pipe(
        Effect.map(([row]) => row && { archived: row.archived, ancestorIds: row.ancestorIds }),
      ),
    mode: () => initiativeMode(db, member),
    people: ({ initiativeId, ancestorIds, onlyUserId, administratorsOnly }) =>
      db
        .select()
        .from(users)
        .where(
          and(
            candidates.activeHuman(member.organisationId),
            onlyUserId ? eq(users.id, onlyUserId) : undefined,
            initiativeId ? candidates.branchPeople(initiativeId, ancestorIds) : undefined,
            administratorsOnly ? eq(users.role, "admin") : undefined,
          ),
        )
        .orderBy(asc(users.displayName), asc(users.id)),
    writable: (initiativeId, people, projectId) =>
      loadInitiativePolicy(db, member, undefined, "scoped").pipe(
        Effect.flatMap(({ rows }) =>
          usersInInitiativeScope(
            db,
            member.organisationId,
            rows,
            people,
            new Set(projectId ? [] : [initiativeId]),
            false,
            true,
            projectId ? [{ id: projectId, initiativeId }] : [],
          ),
        ),
      ),
  } satisfies ApprovalCandidateReads<typeof users.$inferSelect>;
}

export function activeApprovalUserPostgres(db: Db, member: Member, id: string) {
  return db
    .select({ id: users.id })
    .from(users)
    .where(and(candidates.activeHuman(member.organisationId), eq(users.id, id)))
    .pipe(Effect.map((rows) => rows.length > 0));
}

export function approvalCandidatesPostgres(
  db: Db,
  member: Member,
  initiativeId: string | null,
  onlyUserId?: string,
  projectId?: string,
) {
  return approvalCandidatesWith(
    approvalCandidateReadsPostgres(db, member),
    initiativeId,
    onlyUserId,
    projectId,
  );
}

export function validateApprovalApproversPostgres(
  db: Db,
  member: Member,
  initiativeId: string | null,
  input: Readonly<Record<string, string>>,
  enabled: ReadonlySet<string>,
  projectId?: string,
) {
  return validateApprovalApproversWith(
    approvalCandidateReadsPostgres(db, member),
    initiativeId,
    input,
    enabled,
    projectId,
  );
}
