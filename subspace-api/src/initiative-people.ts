import { and, asc, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database } from "./db";
import { type Member } from "./identity";
import { requireInitiativeAdmin } from "./initiative-members";
import { databaseFailure } from "./middleware";
import { byKey, page } from "./paging";
import { problem } from "./problems";
import { listUsers } from "./projects";
import { initiativeMemberships, initiatives, memberActivity, users } from "./schema";
import { dateTimeOrNull, PageQuery } from "./validation";

type Db = (typeof Database)["Service"];

export const PeopleQuery = Schema.Struct({
  ...PageQuery,
  view: Schema.optional(Schema.Literal("initiativeAccess")),
  membership: Schema.optional(Schema.Literal("none")),
});

export function recordActiveMember(db: Db, member: Member, status: number) {
  if (member.agentRank || status < 200 || status >= 300) return Effect.void;
  return db
    .insert(memberActivity)
    .values({
      organisationId: member.organisationId,
      userId: member.id,
      lastActiveAt: sql`clock_timestamp()`,
    })
    .onConflictDoUpdate({
      target: [memberActivity.organisationId, memberActivity.userId],
      set: { lastActiveAt: sql`clock_timestamp()` },
      setWhere: sql`${memberActivity.lastActiveAt} <= clock_timestamp() - interval '5 minutes'`,
    })
    .pipe(
      Effect.asVoid,
      Effect.catch((error) =>
        Effect.logWarning("Could not record member API activity.", databaseFailure(error)),
      ),
    );
}

export function listPeople(member: Member, query: typeof PeopleQuery.Type) {
  if (!query.view) {
    if (query.membership)
      return Effect.fail(
        problem(400, "The membership filter requires the initiative access view."),
      );
    return listUsers(member, query);
  }

  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          yield* requireInitiativeAdmin(tx, member);
          const organisationId = member.organisationId;
          const rows = yield* tx
            .select({
              id: users.id,
              displayName: users.displayName,
              username: users.username,
              email: users.email,
              lastActiveAt: memberActivity.lastActiveAt,
            })
            .from(users)
            .leftJoin(
              memberActivity,
              and(
                eq(memberActivity.organisationId, users.organisationId),
                eq(memberActivity.userId, users.id),
              ),
            )
            .where(
              and(
                eq(users.organisationId, organisationId),
                eq(users.active, true),
                isNull(users.agentRank),
                query.membership
                  ? notExists(
                      tx
                        .select({ one: sql`1` })
                        .from(initiativeMemberships)
                        .where(
                          and(
                            eq(initiativeMemberships.organisationId, organisationId),
                            eq(initiativeMemberships.userId, users.id),
                          ),
                        ),
                    )
                  : undefined,
                query.membership
                  ? notExists(
                      tx
                        .select({ one: sql`1` })
                        .from(initiatives)
                        .where(
                          and(
                            eq(initiatives.organisationId, organisationId),
                            eq(initiatives.ownerId, users.id),
                          ),
                        ),
                    )
                  : undefined,
              ),
            );
          const key = (row: (typeof rows)[number]) => `${row.displayName.toLowerCase()}:${row.id}`;
          const { items, nextCursor } = yield* page(
            rows.sort(byKey(key)),
            { organisationId, view: query.view, membership: query.membership },
            key,
            query.limit,
            query.cursor,
          );
          if (items.length === 0) return { items: [], nextCursor };
          const ids = items.map(({ id }) => id);
          const memberships = yield* tx
            .select({
              userId: initiativeMemberships.userId,
              initiativeId: initiativeMemberships.initiativeId,
              role: initiativeMemberships.role,
            })
            .from(initiativeMemberships)
            .where(
              and(
                eq(initiativeMemberships.organisationId, organisationId),
                inArray(initiativeMemberships.userId, ids),
              ),
            )
            .orderBy(asc(initiativeMemberships.initiativeId));
          const ownerships = yield* tx
            .select({ userId: initiatives.ownerId, id: initiatives.id })
            .from(initiatives)
            .where(
              and(
                eq(initiatives.organisationId, organisationId),
                inArray(initiatives.ownerId, ids),
              ),
            )
            .orderBy(asc(initiatives.id));
          const byMember = Map.groupBy(memberships, ({ userId }) => userId);
          const byOwner = Map.groupBy(ownerships, ({ userId }) => userId);
          return {
            items: items.map(({ id, lastActiveAt, ...person }) => ({
              ...person,
              id,
              kind: "human" as const,
              initiativeMemberships: (byMember.get(id) ?? []).map(({ initiativeId, role }) => ({
                initiativeId,
                role,
              })),
              ownedInitiativeIds: (byOwner.get(id) ?? []).map(
                ({ id: initiativeId }) => initiativeId,
              ),
              lastActiveAt: dateTimeOrNull(lastActiveAt),
            })),
            nextCursor,
          };
        }),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  });
}
