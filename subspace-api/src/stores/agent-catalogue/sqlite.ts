import { and, desc, eq, inArray, isNotNull, type SQLWrapper, sql } from "drizzle-orm";
import { Effect } from "effect";
import { agentNameValues } from "../../db/sqlite-agent-name";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { cursorTimeFromDate } from "../../paging";
import { type SqliteIssueActivity } from "../issue-activity/sqlite";
import { retireChangedUsernameSqlite, usernameEditsSqlite } from "../usernames/sqlite";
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

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

export function agentReadsSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
): AgentReadStore {
  const { users, fleets, ships } = sqlite;
  const scope = and(eq(users.organisationId, organisationId), isNotNull(users.agentRank));
  const rows = () =>
    db
      .select({ agent: users, fleetSlug: fleets.slug, shipName: ships.name })
      .from(users)
      .leftJoin(fleets, eq(users.agentFleetId, fleets.id))
      .leftJoin(ships, eq(users.agentShipId, ships.id));
  return {
    agent: (id) =>
      rows()
        .where(and(scope, eq(users.id, id)))
        .pipe(Effect.map(([row]) => row)),
    // Raw SQL parameters bypass the column codec, so the anchor keeps its own canonical fold.
    page: (limit, anchor) =>
      rows()
        .where(
          and(
            scope,
            anchor
              ? sql`(${users.createdAt}, ${users.id}) < (${anchor.timeMs}, ${anchor.id.toLowerCase()})`
              : undefined,
          ),
        )
        .orderBy(desc(users.createdAt), desc(users.id))
        .limit(limit)
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              ...row,
              cursorTime: cursorTimeFromDate(row.agent.createdAt),
            })),
          ),
        ),
  };
}

const fleetSlug = sql<string | null>`coalesce(${sqlite.fleets.slug}, ${sqlite.users.agentFleet})`;

/** SQLite's lower() folds ASCII only, as PostgreSQL's COLLATE "C" does for usernames and nicks. */
const lowerName = (column: SQLWrapper) => sql`lower(${column})`;

/**
 * The SQLite operations of an agent write transaction. The caller's `BEGIN IMMEDIATE` holds the
 * write lock that PostgreSQL takes on the organisation row, so no lock is taken here. A display
 * name is compared by its comparison key, as PostgreSQL compares it in its database locale;
 * usernames and nicks stay ASCII, as they are everywhere else.
 */
export function agentEditsSqlite(tx: SqliteTransaction): AgentCatalogueEdits {
  return {
    agentNamed: (organisationId, name) =>
      tx
        .select({ agent: sqlite.users, fleet: fleetSlug })
        .from(sqlite.users)
        .leftJoin(sqlite.fleets, eq(sqlite.fleets.id, sqlite.users.agentFleetId))
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId),
            isNotNull(sqlite.users.agentRank),
            eq(sqlite.users.agentNameKey, agentNameValues({ name }).agentNameKey),
          ),
        )
        .pipe(Effect.map(([row]) => row)),
    fleetOfficers: (organisationId, fleetId) =>
      tx
        .select()
        .from(sqlite.users)
        .where(
          and(
            eq(sqlite.users.organisationId, organisationId.toLowerCase()),
            eq(sqlite.users.agentFleetId, fleetId.toLowerCase()),
            inArray(sqlite.users.agentRank, ["rearAdmiral", "captain"]),
            eq(sqlite.users.active, true),
          ),
        ),
    claimants: (organisationId, claim) =>
      tx
        .all<Omit<NameHolder, "active"> & { active: number }>(
          agentClaimantsQuery(
            sqlite,
            lowerName,
            eq(
              sqlite.users.agentNameKey,
              agentNameValues({ name: claim.displayName }).agentNameKey,
            ),
            organisationId,
            claim,
          ),
        )
        .pipe(Effect.map((rows) => rows.map((row) => ({ ...row, active: row.active === 1 })))),
    retiredHolder: (organisationId, name, userId) =>
      usernameEditsSqlite(tx).retiredHolder(organisationId, name, userId),
    insertAgent: (values: AgentInsert) =>
      tx
        .insert(sqlite.users)
        .values({ ...values, ...agentNameValues({ name: values.displayName }) })
        .onConflictDoNothing()
        .returning()
        .pipe(Effect.map(([row]) => row)),
    updateAgent: (old: AgentRow, change: AgentUpdate) =>
      tx
        .update(sqlite.users)
        .set({
          ...change,
          ...(change.displayName === undefined
            ? {}
            : agentNameValues({ name: change.displayName })),
          version: old.version + 1,
          updatedAt: sqlite.epochMilliseconds,
        })
        .where(
          and(
            eq(sqlite.users.organisationId, old.organisationId),
            isNotNull(sqlite.users.agentRank),
            eq(sqlite.users.id, old.id),
          ),
        )
        .returning()
        .pipe(
          Effect.map(([row]) => row),
          Effect.tap((row) =>
            row
              ? retireChangedUsernameSqlite(tx, old.organisationId, old, row.username)
              : Effect.void,
          ),
        ),
  };
}

/** The columns PostgreSQL's access trigger compares: a change to any of them changes access. */
export function accessColumnsChanged(
  before: {
    readonly active: boolean;
    readonly role: string;
    readonly tokenRole: string | null;
    readonly agentRank: string | null;
    readonly agentFleetId: string | null;
  },
  after: typeof before,
) {
  return (
    before.active !== after.active ||
    before.role !== after.role ||
    before.tokenRole !== after.tokenRole ||
    before.agentRank !== after.agentRank ||
    before.agentFleetId !== after.agentFleetId
  );
}

/**
 * The agent edits, with an update that changes an access column publishing an access change
 * after its transaction commits, as PostgreSQL's trigger does. Other updates publish nothing.
 */
export function publishingAgentEditsSqlite(
  tx: SqliteTransaction,
  accessChanged: (organisationId: string) => Effect.Effect<void>,
): AgentCatalogueEdits {
  const edits = agentEditsSqlite(tx);
  return {
    ...edits,
    updateAgent: (old, change) =>
      edits
        .updateAgent(old, change)
        .pipe(
          Effect.tap((row) =>
            row && accessColumnsChanged(old, row) ? accessChanged(row.organisationId) : Effect.void,
          ),
        ),
  };
}

export function agentCatalogueSqlite(activity: SqliteIssueActivity): AgentCatalogueStore {
  const accessChanged = activity.publishAccessChanged;
  return {
    transaction: (work) =>
      activity.db.transaction((tx) => work(publishingAgentEditsSqlite(tx, accessChanged))),
  };
}
