import { and, asc, eq, gt, inArray, isNull, notExists, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database } from "./db";
import { type Member } from "./identity";
import { requireInitiativeAdmin } from "./initiative-members";
import { databaseFailure } from "./middleware";
import { cursorAfter, cursorAnchor } from "./paging";
import { problem } from "./problems";
import { listUsers } from "./projects";
import { initiativeMemberships, initiatives, memberActivity, users } from "./schema";
import { dateTimeOrNull, PageQuery, Ref } from "./validation";

type Db = (typeof Database)["Service"];

export const PeopleQuery = Schema.Struct({
  ...PageQuery,
  view: Schema.optional(Schema.Literal("initiativeAccess")),
  project: Schema.optional(Ref),
  membership: Schema.optional(Schema.Literal("none")),
});

export function recordActiveMember(db: Db, member: Member, status: number) {
  if (member.agentRank || status < 200 || status >= 300) return Effect.void;
  return db
    .execute(sql`
      insert into ${memberActivity} (organisation_id, user_id, last_active_at)
      select ${member.organisationId}::uuid, ${member.id}::uuid, clock_timestamp()
      where not exists (
        select 1 from ${memberActivity}
        where organisation_id = ${member.organisationId} and user_id = ${member.id}
          and last_active_at > clock_timestamp() - interval '5 minutes'
      )
      on conflict (organisation_id, user_id) do update set last_active_at = clock_timestamp()
      where ${memberActivity.lastActiveAt} <= clock_timestamp() - interval '5 minutes'
    `)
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

  if (query.project)
    return Effect.fail(problem(400, "The initiative access view is for the whole organisation."));
  return Effect.gen(function* () {
    const db = yield* Database;
    return yield* db.transaction(
      (tx) =>
        Effect.gen(function* () {
          yield* requireInitiativeAdmin(tx, member);
          const organisationId = member.organisationId;
          const filter = { organisationId, view: query.view, membership: query.membership };
          const after = yield* cursorAnchor(filter, query.cursor);
          const limit = query.limit ?? 50;
          const key = sql<string>`(lower(${users.displayName}) || ':' || ${users.id}::text) collate "C"`;
          const rows = yield* tx
            .select({
              id: users.id,
              displayName: users.displayName,
              username: users.username,
              email: users.email,
              lastActiveAt: memberActivity.lastActiveAt,
              key,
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
                after === undefined ? undefined : gt(key, after),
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
            )
            .orderBy(asc(key))
            .limit(limit + 1);
          const items = rows.slice(0, limit);
          const last = items.at(-1);
          const nextCursor = last && rows.length > limit ? cursorAfter(filter, last.key) : null;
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
            items: items.map(({ id, lastActiveAt, key: _key, ...person }) => ({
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
