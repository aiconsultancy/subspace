import { and, eq, inArray, isNotNull, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { column } from "../../db/column";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import { canonicalName } from "./rules";

type Tables = Pick<typeof postgres | typeof sqlite, "users" | "retiredUsernames" | "fleets">;

type HeldNames = {
  readonly username: string | null;
  readonly nick: string | null;
  readonly agentName: string | null;
};

/** The `keys` that a record holds or that are retired, from the two native reads. */
export function takenNamesFrom(
  held: readonly HeldNames[],
  retired: readonly { readonly name: string }[],
  keys: readonly string[],
) {
  const taken = new Set([
    ...held.flatMap((row) => [row.username, row.nick, row.agentName]),
    ...retired.map((row) => row.name),
  ]);
  return new Set(keys.filter((key) => taken.has(key)));
}

/**
 * The SQL that both username backends share. Each supplies its native schema and the SQL form of
 * its canonical name, so predicates and projections keep that backend's column types and rules.
 */
export function usernameQueries<S extends Tables>(tables: S, nameKey: (column: SQLWrapper) => SQL) {
  const users = column(tables, "users");
  const retired = column(tables, "retiredUsernames");
  const fleets = column(tables, "fleets");
  const username = nameKey(users.username);
  const nick = nameKey(users.agentIrcNick);
  const displayName = nameKey(users.displayName);
  const agent = isNotNull(users.agentRank);
  const anyHeldName = (matches: (key: SQL) => SQL) =>
    or(matches(username), matches(nick), and(agent, matches(displayName)));
  const another = (org: string, userId: string) =>
    and(eq(users.organisationId, org), ne(users.id, userId));
  const retiredName = (org: string, name: string) =>
    and(eq(retired.organisationId, org), eq(retired.name, canonicalName(name)));
  return {
    recordFields: {
      id: column(users, "id"),
      version: column(users, "version"),
      username: column(users, "username"),
      agentRank: column(users, "agentRank"),
    },
    record: (org: string, subject: string) =>
      and(eq(users.organisationId, org), eq(users.subject, subject)),
    heldFields: {
      username: sql<string | null>`${username}`,
      nick: sql<string | null>`${nick}`,
      agentName: sql<string | null>`case when ${agent} then ${displayName} end`,
    },
    heldNames: (org: string, keys: readonly string[]) =>
      and(
        eq(users.organisationId, org),
        anyHeldName((column) => inArray(column, keys)),
      ),
    nameHeldByAnother: (org: string, key: string, userId: string) =>
      and(
        another(org, userId),
        anyHeldName((column) => eq(column, key)),
      ),
    usernameHeldByAnother: (org: string, key: string, userId: string) =>
      and(another(org, userId), eq(username, key)),
    retiredNames: (org: string, keys: readonly string[]) =>
      and(eq(retired.organisationId, org), inArray(retired.name, keys)),
    retiredName,
    retiredByAnother: (org: string, name: string, userId?: string) =>
      and(retiredName(org, name), userId ? ne(retired.userId, userId) : undefined),
    holderFields: {
      displayName: column(users, "displayName"),
      agentRank: column(users, "agentRank"),
      active: column(users, "active"),
      fleet: sql<string | null>`coalesce(${fleets.slug}, ${users.agentFleet})`,
    },
    holderJoin: and(eq(users.organisationId, retired.organisationId), eq(users.id, retired.userId)),
    holderFleetJoin: eq(fleets.id, users.agentFleetId),
  };
}
