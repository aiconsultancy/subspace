import { directorySearch, postgresLiteralSearch } from "../../db/literal-search";
import { and, asc, gt, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { lockInitiativeWrites } from "../../organisation-lock";
import {
  initiativeMemberships,
  initiatives,
  memberActivity,
  projects,
  projectMemberships,
  users,
} from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { initiativeGrantQueries, projectGrantQueries } from "../initiative-access/query";
import type { RosterEdits, RosterStore } from "./contract";
import { rosterQueries } from "./query";

const repeatableRead = { isolationLevel: "repeatable read", accessMode: "read only" } as const;
const grants = initiativeGrantQueries({ initiatives, initiativeMemberships });
const projectGrants = projectGrantQueries({ projects, projectMemberships });
const query = rosterQueries({
  users,
  initiatives,
  initiativeMemberships,
  memberActivity,
  projects,
  projectMemberships,
});
const peopleKey = sql<string>`(lower(${users.displayName}) || ':' || ${users.id}::text) collate "C"`;

export function rosterEditsPostgres(tx: EffectPgDatabase): RosterEdits {
  return {
    actor: (organisationId, userId) =>
      tx
        .select(query.actorFields)
        .from(users)
        .where(query.actor(organisationId, userId))
        .pipe(Effect.map(([row]) => row)),
    initiative: (organisationId, id) =>
      tx
        .select()
        .from(initiatives)
        .where(query.initiativeScope(organisationId, id))
        .pipe(Effect.map(([row]) => row)),
    roster: (organisationId, initiativeId, after, take) =>
      tx
        .select(query.rosterFields)
        .from(initiativeMemberships)
        .innerJoin(users, query.rosterJoin)
        .where(query.roster(organisationId, initiativeId, after))
        .orderBy(query.rosterOrder)
        .limit(take),
    membership: (organisationId, initiativeId, userId) =>
      tx
        .select(query.membershipFields)
        .from(initiativeMemberships)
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
        .update(initiatives)
        .set({ version, updatedAt: sql`now()` })
        .where(query.initiativeScope(organisationId, id))
        .pipe(Effect.asVoid),
    audit: (actor, fields) => recordAuditPostgres(tx, actor, fields).pipe(Effect.asVoid),
    people: (organisationId, scope, after, take) =>
      tx
        .select({ ...query.peopleFields(scope.useTokenRole), key: peopleKey })
        .from(users)
        .leftJoin(memberActivity, query.peopleActivityJoin)
        .where(
          and(
            query.people(organisationId, scope),
            directorySearch(users, postgresLiteralSearch, scope.q),
            after === undefined ? undefined : gt(peopleKey, after),
          ),
        )
        .orderBy(asc(peopleKey))
        .limit(take),
    personMemberships: (organisationId, userIds) =>
      tx
        .select(grants.memberships)
        .from(initiativeMemberships)
        .where(grants.membershipScope(organisationId, userIds))
        .orderBy(asc(initiativeMemberships.initiativeId)),
    personProjectMemberships: (organisationId, userIds) =>
      tx
        .select(projectGrants.selection)
        .from(projectMemberships)
        .innerJoin(projects, projectGrants.join)
        .where(projectGrants.scope(organisationId, userIds))
        .orderBy(asc(projectMemberships.projectId)),
    personOwnerships: (organisationId, userIds) =>
      tx
        .select(query.ownershipFields)
        .from(initiatives)
        .where(query.ownership(organisationId, userIds))
        .orderBy(asc(initiatives.id)),
  };
}

/**
 * The PostgreSQL roster store. A read takes a repeatable-read snapshot. A write locks the
 * organisation's row before its first read, which serialises it with the other initiative writes.
 */
export function rosterStorePostgres(db: EffectPgDatabase): RosterStore {
  return {
    transaction: (work, organisationId, kind) =>
      kind === "read"
        ? db.transaction((tx) => work(rosterEditsPostgres(tx)), repeatableRead)
        : db.transaction((tx) =>
            Effect.andThen(lockInitiativeWrites(tx, organisationId), work(rosterEditsPostgres(tx))),
          ),
  };
}
