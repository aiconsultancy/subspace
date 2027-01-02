import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { Database } from "../../db";
import { cursorTime } from "../../paging";
import { fleets, ships, users } from "../../schema";
import { retiredHolder } from "../../usernames";
import { usernameKey } from "../usernames/postgres";
import type {
  AgentCatalogueEdits,
  AgentCatalogueStore,
  AgentInsert,
  AgentRow,
  AgentUpdate,
  NameHolder,
} from "./contract";
import { agentClaimantsQuery } from "./queries";
import type { AgentReadStore } from "./reads";

type Db = (typeof Database)["Service"];

export const agentScopePostgres = (organisationId: string, id?: string) =>
  and(
    eq(users.organisationId, organisationId),
    isNotNull(users.agentRank),
    id ? eq(users.id, id) : undefined,
  );

export function agentReadsPostgres(db: Db, organisationId: string): AgentReadStore {
  const rows = (id?: string) =>
    db
      .select({
        agent: users,
        fleetSlug: fleets.slug,
        shipName: ships.name,
        cursorTime: cursorTime(users.createdAt),
      })
      .from(users)
      .leftJoin(fleets, eq(users.agentFleetId, fleets.id))
      .leftJoin(ships, eq(users.agentShipId, ships.id))
      .where(agentScopePostgres(organisationId, id))
      .$dynamic();
  return {
    agent: (id) => rows(id).pipe(Effect.map(([row]) => row)),
    page: (limit, anchor) =>
      rows()
        .where(
          and(
            agentScopePostgres(organisationId),
            anchor
              ? sql`(${users.createdAt}, ${users.id}) < (${anchor.time}::timestamptz, ${anchor.id}::uuid)`
              : undefined,
          ),
        )
        .orderBy(desc(users.createdAt), desc(users.id))
        .limit(limit),
  };
}

const fleetSlug = sql<string | null>`coalesce(${fleets.slug}, ${users.agentFleet})`;

/**
 * The PostgreSQL operations of an agent write transaction, on the transaction the caller holds.
 * The caller's organisation lock serialises every change, so nothing is taken here.
 */
export function agentEditsPostgres(tx: Db): AgentCatalogueEdits {
  return {
    agentNamed: (organisationId, name) =>
      Effect.map(
        tx
          .select({ agent: users, fleet: fleetSlug })
          .from(users)
          .leftJoin(fleets, eq(fleets.id, users.agentFleetId))
          .where(
            and(
              eq(users.organisationId, organisationId),
              isNotNull(users.agentRank),
              sql`lower(${users.displayName}) = lower(${name})`,
            ),
          ),
        ([row]) => row,
      ),
    fleetOfficers: (organisationId, fleetId) =>
      tx
        .select()
        .from(users)
        .where(
          and(
            eq(users.organisationId, organisationId),
            eq(users.agentFleetId, fleetId),
            inArray(users.agentRank, ["rearAdmiral", "captain"]),
            eq(users.active, true),
          ),
        ),
    claimants: (organisationId, claim) =>
      tx.execute<NameHolder>(
        agentClaimantsQuery(
          { users, fleets },
          usernameKey,
          sql`lower(${users.displayName}) = lower(${claim.displayName})`,
          organisationId,
          claim,
        ),
        "objects",
      ),
    retiredHolder: (organisationId, name, userId) =>
      retiredHolder(tx, organisationId, name, userId),
    insertAgent: (values: AgentInsert) =>
      Effect.map(tx.insert(users).values(values).onConflictDoNothing().returning(), ([row]) => row),
    updateAgent: (old: AgentRow, change: AgentUpdate) =>
      Effect.map(
        tx
          .update(users)
          .set({ ...change, version: old.version + 1, updatedAt: sql`now()` })
          .where(agentScopePostgres(old.organisationId, old.id))
          .returning(),
        ([row]) => row,
      ),
  };
}

export function agentCataloguePostgres(db: Db): AgentCatalogueStore {
  return {
    transaction: (work) => db.transaction((tx) => work(agentEditsPostgres(tx))),
  };
}
