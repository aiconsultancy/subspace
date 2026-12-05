import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { loadInitiativePolicy } from "../../initiative-policy";
import { lockInitiativeWrites } from "../../organisation-lock";
import { initiativeFleets, initiativeMemberships, initiatives, users } from "../../schema";
import { recordAuditPostgres } from "../audit/postgres";
import { fleetExistsPostgres } from "../fleet-lookup/postgres";
import { postgresRows } from "../fleet-reads/queries";
import { fleetOwnershipPostgres } from "../fleet-ownership/postgres";
import { requireInitiativeAdministrator } from "../initiative-members/policy";
import { rosterEditsPostgres } from "../initiative-members/postgres";
import { initiativeMembershipScope } from "../initiative-members/query";
import { loadInitiativeRowsPostgres, readInitiativeInPostgres } from "../initiative-reads/postgres";
import { initiativeRowsOf } from "../initiative-reads/reads";
import { editInitiativeCatalogue } from "../initiative-repositories";
import type { InitiativeEdits, InitiativeWriteStore } from "./contract";

const membershipScope = initiativeMembershipScope({ initiativeMemberships });

function initiativeEditsPostgres(tx: EffectPgDatabase): InitiativeEdits {
  return {
    rows: (organisationId) => loadInitiativeRowsPostgres(tx, organisationId),
    policy: (member, rows) => loadInitiativePolicy(tx, member, initiativeRowsOf(rows)),
    requireAdmin: (member) => requireInitiativeAdministrator(rosterEditsPostgres(tx), member),
    ownership: fleetOwnershipPostgres(tx),
    activeUsers: (organisationId, ids, humanOnly) =>
      tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.active, true),
            humanOnly ? isNull(users.agentRank) : undefined,
            inArray(users.id, [...ids]),
          ),
        ),
    fleetExists: (organisationId, id) => fleetExistsPostgres(tx, organisationId, id),
    repositories: editInitiativeCatalogue(postgresRows(tx), (query) => tx.execute(query)),
    replaceFleetLinks: (organisationId, initiativeId, fleetIds) =>
      Effect.gen(function* () {
        yield* tx
          .delete(initiativeFleets)
          .where(
            and(
              eq(initiativeFleets.organisationId, organisationId),
              eq(initiativeFleets.initiativeId, initiativeId),
            ),
          );
        if (fleetIds.length)
          yield* tx
            .insert(initiativeFleets)
            .values(fleetIds.map((fleetId) => ({ organisationId, initiativeId, fleetId })));
      }),
    memberships: (organisationId, initiativeId) =>
      tx
        .select({ userId: initiativeMemberships.userId, role: initiativeMemberships.role })
        .from(initiativeMemberships)
        .where(membershipScope(organisationId, initiativeId)),
    insertInitiative: (values) =>
      tx
        .insert(initiatives)
        .values(values)
        .returning()
        .pipe(Effect.map(([row]) => row)),
    insertMemberships: (organisationId, initiativeId, userIds) =>
      tx
        .insert(initiativeMemberships)
        .values(userIds.map((userId) => ({ organisationId, initiativeId, userId })))
        .pipe(Effect.asVoid),
    deleteMemberships: (organisationId, initiativeId, userIds) =>
      tx
        .delete(initiativeMemberships)
        .where(
          and(
            membershipScope(organisationId, initiativeId),
            inArray(initiativeMemberships.userId, [...userIds]),
          ),
        )
        .pipe(Effect.asVoid),
    updateInitiative: (organisationId, id, changes) =>
      tx
        .update(initiatives)
        .set({ ...changes, version: sql`${initiatives.version} + 1`, updatedAt: sql`now()` })
        .where(and(eq(initiatives.organisationId, organisationId), eq(initiatives.id, id)))
        .pipe(Effect.asVoid),
    audit: (actor, fields) => recordAuditPostgres(tx, actor, fields).pipe(Effect.asVoid),
    read: (member, id) => readInitiativeInPostgres(tx, member, id),
  };
}

/** The PostgreSQL initiative writes, each transaction locked on the organisation's row first. */
export function initiativeWritesPostgres(db: EffectPgDatabase): InitiativeWriteStore {
  return {
    transaction: (work, organisationId) =>
      db.transaction((tx) =>
        Effect.andThen(lockInitiativeWrites(tx, organisationId), work(initiativeEditsPostgres(tx))),
      ),
  };
}
