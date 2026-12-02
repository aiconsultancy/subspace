import { and, asc, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import type { Database } from "./db";
import type { Member } from "./identity";
import { initiativePlacements } from "./initiatives";
import { initiativeMode, loadInitiativePolicy, usersInInitiativeScope } from "./initiative-policy";
import { problem } from "./problems";
import { initiativeMemberships, initiatives, initiativeStakeholders, users } from "./schema";
import { Line, Uuid } from "./validation";

type Db = (typeof Database)["Service"];
export const ApprovalCandidates = Schema.Struct({
  items: Schema.Array(Schema.Struct({ userId: Uuid, displayName: Line(200) })),
});

function activeHuman(member: Member) {
  return and(
    eq(users.organisationId, member.organisationId),
    eq(users.active, true),
    isNull(users.agentRank),
  );
}

export function activeApprovalUser(db: Db, member: Member, id: string) {
  return db
    .select({ id: users.id })
    .from(users)
    .where(and(activeHuman(member), eq(users.id, id)))
    .pipe(Effect.map((rows) => rows.length > 0));
}

export function approvalCandidates(
  db: Db,
  member: Member,
  initiativeId: string | null,
  onlyUserId?: string,
) {
  if (!initiativeId) return Effect.succeed([]);
  return Effect.gen(function* () {
    const [initiative] = yield* initiativePlacements(db, member.organisationId, {
      id: initiativeId,
    });
    if (!initiative || initiative.archived) return [];
    const mode = yield* initiativeMode(db, member);
    const ids = mode === "scoped" ? initiative.ancestorIds : [initiativeId];
    const people = yield* db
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
                    inArray(initiatives.id, ids),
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
                    inArray(initiativeMemberships.initiativeId, ids),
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
      .orderBy(asc(users.displayName), asc(users.id));
    const eligible =
      mode === "organisation"
        ? people
        : yield* Effect.gen(function* () {
            const { rows } = yield* loadInitiativePolicy(db, member, undefined, mode);
            const writable = yield* usersInInitiativeScope(
              db,
              member.organisationId,
              rows,
              people,
              new Set([initiativeId]),
              false,
              true,
            );
            return people.filter(({ id }) => writable.has(id));
          });
    return eligible.map(({ id, displayName }) => ({ userId: id, displayName }));
  });
}

export function validateApprovalApprovers(
  db: Db,
  member: Member,
  initiativeId: string | null,
  input: Readonly<Record<string, string>>,
  enabled: ReadonlySet<string>,
) {
  return Effect.gen(function* () {
    const entries = Object.entries(input).map(
      ([type, id]) => [type.toLowerCase(), id.toLowerCase()] as const,
    );
    if (
      new Set(entries.map(([type]) => type)).size !== entries.length ||
      entries.some(([type]) => !enabled.has(type))
    )
      return yield* Effect.fail(
        problem(400, "Choose approvers for distinct, enabled human approval types."),
      );
    if (entries.length) {
      const candidates = new Set(
        (yield* approvalCandidates(db, member, initiativeId)).map(({ userId }) => userId),
      );
      if (entries.some(([, id]) => !candidates.has(id)))
        return yield* Effect.fail(
          problem(
            400,
            "Choose an active human member or linked stakeholder of the project initiative.",
          ),
        );
    }
    return Object.fromEntries(entries);
  });
}
