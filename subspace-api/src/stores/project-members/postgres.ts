import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockInitiativeWrites } from "../../organisation-lock";
import { projectMemberships, projectChatTopics, projects, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import type { ProjectRosterEdits, ProjectRosterStore } from "./contract";
import { rosterEditsPostgres as initiativeEdits } from "../initiative-members/postgres";
import { postgresInitiativeAuthorisation } from "../initiative-access/postgres";
import { rosterQueries } from "./query";

const repeatableRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const query = rosterQueries({ users, projects, projectMemberships, projectChatTopics });

export function projectRosterEditsPostgres(
  tx: EffectPgDatabase,
  write: boolean,
): ProjectRosterEdits {
  return {
    scopedPolicy: postgresInitiativeAuthorisation(tx).scoped,
    topics: (organisationId, projectId, userId) =>
      tx
        .select({ topics: projectChatTopics.topics })
        .from(projectChatTopics)
        .where(query.topicScope(organisationId, projectId, userId))
        .pipe(Effect.map(([row]) => row?.topics ?? [])),
    setTopics: (organisationId, projectId, userId, topics) =>
      topics.length === 0
        ? tx
            .delete(projectChatTopics)
            .where(query.topicScope(organisationId, projectId, userId))
            .pipe(Effect.asVoid)
        : tx
            .insert(projectChatTopics)
            .values({ organisationId, projectId, userId, topics })
            .onConflictDoUpdate({
              target: [
                projectChatTopics.organisationId,
                projectChatTopics.projectId,
                projectChatTopics.userId,
              ],
              set: { topics },
            })
            .pipe(Effect.asVoid),
    actor: (organisationId, userId) =>
      tx
        .select(query.actorFields)
        .from(users)
        .where(query.actor(organisationId, userId))
        .pipe(Effect.map(([row]) => row)),
    initiative: initiativeEdits(tx).initiative,
    project: (organisationId, id) =>
      (write
        ? tx
            .select()
            .from(projects)
            .where(query.projectScope(organisationId, id))
            .for("no key update")
        : tx.select().from(projects).where(query.projectScope(organisationId, id))
      ).pipe(Effect.map(([row]) => row)),
    roster: (organisationId, initiativeId, after, take) =>
      tx
        .select(query.rosterFields)
        .from(projectMemberships)
        .innerJoin(users, query.rosterJoin)
        .where(query.roster(organisationId, initiativeId, after))
        .orderBy(query.rosterOrder)
        .limit(take),
    membership: (organisationId, initiativeId, userId) =>
      tx
        .select(query.membershipFields)
        .from(projectMemberships)
        .where(query.membership(organisationId, initiativeId, userId))
        .pipe(Effect.map(([row]) => row?.role)),
    activeUser: (organisationId, userId) =>
      tx
        .select(query.activeUserFields)
        .from(users)
        .where(query.activeUser(organisationId, userId))
        .pipe(Effect.map(([row]) => row)),
    upsertMembership: (organisationId, initiativeId, userId, role) =>
      tx
        .execute(query.upsertMembership(organisationId, initiativeId, userId, role), "objects")
        .pipe(Effect.asVoid),
    deleteMembership: (organisationId, initiativeId, userId) =>
      tx
        .execute(query.deleteMembership(organisationId, initiativeId, userId), "objects")
        .pipe(Effect.asVoid),
    setVersion: (organisationId, id, version) =>
      tx
        .update(projects)
        .set({ version, updatedAt: sql`now()` })
        .where(query.projectScope(organisationId, id))
        .pipe(Effect.asVoid),
    audit: (actor, fields) => recordAuditPostgres(tx, actor, fields).pipe(Effect.asVoid),
  };
}

/**
 * The PostgreSQL roster store. A read takes a repeatable-read snapshot. A write locks the
 * organisation's row before its first read, which serialises it with the other initiative writes.
 */
export function projectRosterStorePostgres(db: EffectPgDatabase): ProjectRosterStore {
  return {
    transaction: (work, organisationId, kind) =>
      kind === "read"
        ? db.transaction((tx) => work(projectRosterEditsPostgres(tx, false)), repeatableRead)
        : db.transaction((tx) =>
            Effect.andThen(
              lockInitiativeWrites(tx, organisationId),
              work(projectRosterEditsPostgres(tx, true)),
            ),
          ),
  };
}
