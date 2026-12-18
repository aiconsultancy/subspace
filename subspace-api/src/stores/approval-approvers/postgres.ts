import { and, asc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import {
  initiativeMode,
  loadInitiativePolicy,
  usersInInitiativeScope,
} from "../../initiative-policy";
import type { Member } from "../../identity";
import { initiativeMemberships, initiatives, initiativeStakeholders, users } from "../../schema";
import { approvalCandidateQueries } from "./query";
import {
  type ApprovalCandidateReads,
  type ApprovalPlacement,
  approvalCandidatesWith,
  buildApprovalPlacements,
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
  let cachedMode: "organisation" | "scoped" | undefined;
  let cachedPlacements: Map<string, ApprovalPlacement> | undefined;
  let cachedScopedRows: Effect.Success<ReturnType<typeof loadInitiativePolicy>>["rows"] | undefined;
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
            .where(eq(initiatives.organisationId, member.organisationId));
          cachedPlacements = buildApprovalPlacements(all);
        }
        return cachedPlacements.get(initiativeId.toLowerCase());
      }),
    mode: () =>
      cachedMode !== undefined
        ? Effect.succeed(cachedMode)
        : initiativeMode(db, member).pipe(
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
            candidates.activeHuman(member.organisationId),
            onlyUserId ? eq(users.id, onlyUserId) : undefined,
            initiativeId ? candidates.branchPeople(initiativeId, ancestorIds) : undefined,
            administratorsOnly ? eq(users.role, "admin") : undefined,
          ),
        )
        .orderBy(asc(users.displayName), asc(users.id)),
    writable: (initiativeId, people, projectId) =>
      Effect.gen(function* () {
        if (!cachedScopedRows) {
          const { rows } = yield* loadInitiativePolicy(db, member, undefined, "scoped");
          cachedScopedRows = rows;
        }
        return yield* usersInInitiativeScope(
          db,
          member.organisationId,
          cachedScopedRows,
          people,
          new Set(projectId ? [] : [initiativeId]),
          false,
          true,
          projectId ? [{ id: projectId, initiativeId }] : [],
        );
      }),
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
