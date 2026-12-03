import { and, desc, eq, isNotNull, ne, or, type SQLWrapper, sql } from "drizzle-orm";
import { Effect } from "effect";
import { agentNameValues } from "../../db/sqlite-agent-name";
import type { SqliteDatabase } from "../../db/sqlite";
import * as sqlite from "../../db/sqlite-schema";
import { cursorTimeFromDate } from "../../paging";
import { type IssueActivityPublisher, publishAccessChangedSqlite } from "../issue-activity/sqlite";
import { retireChangedUsernameSqlite, usernameEditsSqlite } from "../usernames/sqlite";
import type {
  AgentCatalogueEdits,
  AgentCatalogueStore,
  AgentInsert,
  AgentRow,
  AgentUpdate,
  NameClaim,
} from "./contract";
import type { AgentReadStore } from "./reads";

type SqliteTransaction = Parameters<Parameters<SqliteDatabase["transaction"]>[0]>[0];

export function agentReadsSqlite(
  db: Pick<SqliteDatabase, "select">,
  organisationId: string,
): AgentReadStore {
  const { users, fleets, ships } = sqlite;
  const scope = and(
    eq(users.organisationId, organisationId.toLowerCase()),
    isNotNull(users.agentRank),
  );
  const rows = () =>
    db
      .select({ agent: users, fleetSlug: fleets.slug, shipName: ships.name })
      .from(users)
      .leftJoin(fleets, eq(users.agentFleetId, fleets.id))
      .leftJoin(ships, eq(users.agentShipId, ships.id));
  return {
    agent: (id) =>
      rows()
        .where(and(scope, eq(users.id, id.toLowerCase())))
        .pipe(Effect.map(([row]) => row)),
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
    claimants: (organisationId, claim) => claimantsSqlite(tx, organisationId, claim),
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

function claimantsSqlite(tx: SqliteTransaction, organisationId: string, claim: NameClaim) {
  const { nameKey, nickKey } = claim;
  return tx
    .select({
      displayName: sqlite.users.displayName,
      agentRank: sqlite.users.agentRank,
      active: sqlite.users.active,
      subject: sqlite.users.subject,
      agentIrcNick: sqlite.users.agentIrcNick,
      username: sqlite.users.username,
      fleet: fleetSlug,
    })
    .from(sqlite.users)
    .leftJoin(sqlite.fleets, eq(sqlite.fleets.id, sqlite.users.agentFleetId))
    .where(
      and(
        eq(sqlite.users.organisationId, organisationId),
        claim.excludeId ? ne(sqlite.users.id, claim.excludeId) : undefined,
        or(
          eq(sqlite.users.subject, claim.subject),
          and(
            isNotNull(sqlite.users.agentRank),
            eq(
              sqlite.users.agentNameKey,
              agentNameValues({ name: claim.displayName }).agentNameKey,
            ),
          ),
          nickKey === null
            ? undefined
            : or(
                eq(lowerName(sqlite.users.agentIrcNick), nickKey),
                eq(lowerName(sqlite.users.username), nickKey),
              ),
          claim.newName
            ? or(
                eq(lowerName(sqlite.users.agentIrcNick), nameKey),
                eq(lowerName(sqlite.users.username), nameKey),
              )
            : undefined,
          claim.newNick && nickKey !== null
            ? and(
                isNotNull(sqlite.users.agentRank),
                eq(lowerName(sqlite.users.displayName), nickKey),
              )
            : undefined,
        ),
      ),
    )
    .limit(8);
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

export function agentCatalogueSqlite(
  db: SqliteDatabase,
  publish: IssueActivityPublisher,
): AgentCatalogueStore {
  const accessChanged = (organisationId: string) =>
    publishAccessChangedSqlite(db, publish, organisationId);
  return {
    transaction: (work) =>
      db.transaction((tx) => work(publishingAgentEditsSqlite(tx, accessChanged))),
  };
}
