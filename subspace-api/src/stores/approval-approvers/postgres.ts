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
  type ApprovalPlacement,
  type CachedApprovalCandidateReads,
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
  let cachedMode: "organisation" | "scoped" | undefined;
  const cachedPlacements = new Map<string, ApprovalPlacement | undefined>();
  let cachedScopedRows: Effect.Success<ReturnType<typeof loadInitiativePolicy>>["rows"] | undefined;
  return {
    preloadPlacements: (initiativeIds: readonly string[]) => {
      const missing = [...new Set(initiativeIds.map((id) => id.toLowerCase()))].filter(
        (id) => !cachedPlacements.has(id),
      );
      if (!missing.length) return Effect.void;
      return initiativePlacements(db, member.organisationId, { ids: missing }).pipe(
        Effect.map((rows) => {
          const found = new Map(
            rows.map((row) => [
              row.id.toLowerCase(),
              { archived: row.archived, ancestorIds: row.ancestorIds },
            ]),
          );
          for (const id of missing) cachedPlacements.set(id, found.get(id));
        }),
      );
    },
    placement: (initiativeId) => {
      const key = initiativeId.toLowerCase();
      if (cachedPlacements.has(key)) return Effect.succeed(cachedPlacements.get(key));
      return initiativePlacements(db, member.organisationId, { id: initiativeId }).pipe(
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
  } satisfies CachedApprovalCandidateReads<typeof users.$inferSelect>;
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
