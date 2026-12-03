import { and, desc, eq, isNotNull, ne, or, sql, type SQLWrapper } from "drizzle-orm";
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
  NameClaim,
} from "./contract";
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

/** A name's canonical form in SQL: the same key as the username and IRC nick unique index. */
const nameAs = (column: SQLWrapper, key: string) => sql`${usernameKey(column)} = ${key}`;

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
    claimants: (organisationId, claim) => claimantsPostgres(tx, organisationId, claim),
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

function claimantsPostgres(tx: Db, organisationId: string, claim: NameClaim) {
  const { nameKey, nickKey } = claim;
  return Effect.map(
    tx
      .select({
        displayName: users.displayName,
        agentRank: users.agentRank,
        active: users.active,
        subject: users.subject,
        agentIrcNick: users.agentIrcNick,
        username: users.username,
        fleet: fleetSlug,
      })
      .from(users)
      .leftJoin(fleets, eq(fleets.id, users.agentFleetId))
      .where(
        and(
          eq(users.organisationId, organisationId),
          claim.excludeId ? ne(users.id, claim.excludeId) : undefined,
          or(
            eq(users.subject, claim.subject),
            and(
              isNotNull(users.agentRank),
              sql`lower(${users.displayName}) = lower(${claim.displayName})`,
            ),
            nickKey === null
              ? undefined
              : or(nameAs(users.agentIrcNick, nickKey), nameAs(users.username, nickKey)),
            claim.newName
              ? or(nameAs(users.agentIrcNick, nameKey), nameAs(users.username, nameKey))
              : undefined,
            claim.newNick && nickKey !== null
              ? and(isNotNull(users.agentRank), nameAs(users.displayName, nickKey))
              : undefined,
          ),
        ),
      )
      .limit(8),
    (rows) => rows,
  );
}

export function agentCataloguePostgres(db: Db): AgentCatalogueStore {
  return {
    transaction: (work) => db.transaction((tx) => work(agentEditsPostgres(tx))),
  };
}
