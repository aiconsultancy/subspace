import { and, eq, lte, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { Database } from "./db";
import type { SqliteDatabase } from "./db/sqlite";
import { memberActivity as sqliteMemberActivity } from "./db/sqlite-schema";
import { onBackend } from "./db/selected";
import { type Member } from "./identity";
import { databaseFailure } from "./middleware";
import { problem } from "./problems";
import { listUsers } from "./projects";
import { memberActivity } from "./schema";
import { PageQuery, Paragraph, Ref, Uuid } from "./validation";
import { listPeopleWith } from "./stores/initiative-members/people";
import { rosterStorePostgres } from "./stores/initiative-members/postgres";
import { rosterStoreSqlite } from "./stores/initiative-members/sqlite";

type Db = (typeof Database)["Service"];

export const PeopleQuery = Schema.Struct({
  ...PageQuery,
  q: Schema.optional(Paragraph(200)),
  kind: Schema.optional(Schema.Literals(["human", "agent"])),
  view: Schema.optional(Schema.Literal("initiativeAccess")),
  project: Schema.optional(Ref),
  projectKeys: Schema.optional(
    Schema.Array(Ref).check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  ),
  reviewInitiative: Schema.optional(Uuid),
  decisionAssignees: Schema.optional(Schema.Literal("true")),
  membership: Schema.optional(Schema.Literal("none")),
});

/** The sign-in lookup already read this stamp. Missing timestamps and concurrent
 * first requests still use the database's conditional write. */
function needsActivity(member: Member, status: number) {
  return (
    !member.agentRank &&
    status >= 200 &&
    status < 300 &&
    (!member.activityAt || member.activityAt.getTime() <= Date.now() - 5 * 60_000)
  );
}

export function recordActiveMember(db: Db, member: Member, status: number) {
  if (!needsActivity(member, status)) return Effect.void;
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

/** The SQLite twin of `recordActiveMember`: one upsert, throttled to one write per five minutes. */
export function recordActiveMemberSqlite(db: SqliteDatabase, member: Member, status: number) {
  if (!needsActivity(member, status)) return Effect.void;
  const now = new Date();
  const cutoff = now.getTime() - 5 * 60 * 1000;
  return Effect.gen(function* () {
    // Check via a lock-free WAL read first so steady-state requests avoid taking the write lock.
    const [existing] = yield* db
      .select({ lastActiveAt: sqliteMemberActivity.lastActiveAt })
      .from(sqliteMemberActivity)
      .where(
        and(
          eq(sqliteMemberActivity.organisationId, member.organisationId),
          eq(sqliteMemberActivity.userId, member.id),
        ),
      )
      .limit(1);
    if (existing && existing.lastActiveAt.getTime() > cutoff) return;
    yield* db
      .insert(sqliteMemberActivity)
      .values({ organisationId: member.organisationId, userId: member.id, lastActiveAt: now })
      .onConflictDoUpdate({
        target: [sqliteMemberActivity.organisationId, sqliteMemberActivity.userId],
        set: { lastActiveAt: now },
        where: lte(sqliteMemberActivity.lastActiveAt, new Date(cutoff)),
      });
  }).pipe(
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

  if (query.project || query.projectKeys || query.decisionAssignees || query.reviewInitiative)
    return Effect.fail(problem(400, "The initiative access view is for the whole organisation."));
  return onBackend({
    postgres: (db) => listPeopleWith(rosterStorePostgres(db), member, query),
    sqlite: (activity) => listPeopleWith(rosterStoreSqlite(activity), member, query),
  });
}
