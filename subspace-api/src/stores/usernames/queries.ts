import { and, eq, inArray, isNotNull, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { column } from "../../db/column";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import type * as postgres from "../../schema";
import type * as sqlite from "../../db/sqlite-schema";
import type { RetiredHolder, UsernameAccount } from "./contract";
import { canonicalName } from "./rules";

type Tables = Pick<
  typeof postgres | typeof sqlite,
  "users" | "retiredUsernames" | "fleets" | "serviceAgents"
>;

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
 * its canonical name, and reads run on the caller's transaction.
 */
export function usernameQueries<S extends Tables>(
  tables: S,
  nameKey: (column: SQLWrapper) => SQL,
  lock: SQL,
  read: <Row extends object>(query: SQL) => Effect.Effect<Row[], EffectDrizzleQueryError>,
) {
  const users = column(tables, "users");
  const retired = column(tables, "retiredUsernames");
  const fleets = column(tables, "fleets");
  const serviceAgents = column(tables, "serviceAgents");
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
  const retiredByAnother = (org: string, name: string, userId?: string) =>
    and(retiredName(org, name), userId ? ne(retired.userId, userId) : undefined);
  const exists = (query: SQL) => read(query).pipe(Effect.map((rows) => rows.length > 0));
  return {
    recordOf: (org: string, ref: { subject: string } | { userId: string }) =>
      read<UsernameAccount>(sql`
        select ${users.id} as "id", ${users.version} as "version",
          ${users.username} as "username", ${users.agentRank} as "agentRank",
          ${users.role} as "role", ${users.tokenRole} as "tokenRole", ${users.active} as "active",
          exists (
            select 1 from ${tables.serviceAgents}
            where ${and(eq(serviceAgents.organisationId, users.organisationId), eq(serviceAgents.userId, users.id))}
          ) as "service"
        from ${tables.users}
        where ${and(eq(users.organisationId, org), "userId" in ref ? eq(users.id, ref.userId) : eq(users.subject, ref.subject))}
        ${lock}
      `).pipe(
        Effect.map(
          ([row]) => row && { ...row, active: Boolean(row.active), service: Boolean(row.service) },
        ),
      ),
    nameHeldByAnother: (org: string, key: string, userId: string) =>
      exists(sql`
        select ${users.id} from ${tables.users}
        where ${and(
          another(org, userId),
          anyHeldName((column) => eq(column, key)),
        )}
      `),
    usernameHeldByAnother: (org: string, key: string, userId: string) =>
      exists(sql`
        select ${users.id} from ${tables.users}
        where ${and(another(org, userId), eq(username, key))}
      `),
    takenNames: (org: string, keys: readonly string[]) =>
      Effect.gen(function* () {
        const held = yield* read<HeldNames>(sql`
          select ${username} as "username", ${nick} as "nick",
            case when ${agent} then ${displayName} end as "agentName"
          from ${tables.users}
          where ${and(
            eq(users.organisationId, org),
            anyHeldName((column) => inArray(column, keys)),
          )}
        `);
        const retiredRows = yield* read<{ name: string }>(sql`
          select ${retired.name} as "name" from ${tables.retiredUsernames}
          where ${and(eq(retired.organisationId, org), inArray(retired.name, keys))}
        `);
        return takenNamesFrom(held, retiredRows, keys);
      }),
    retiredByAnother: (org: string, name: string, userId?: string) =>
      exists(sql`
        select ${retired.name} from ${tables.retiredUsernames}
        where ${retiredByAnother(org, name, userId)}
      `),
    retiredHolder: (org: string, name: string, userId?: string) =>
      read<Omit<RetiredHolder, "active"> & { active: boolean | number }>(sql`
        select ${users.displayName} as "displayName", ${users.agentRank} as "agentRank",
          ${users.active} as "active", coalesce(${fleets.slug}, ${users.agentFleet}) as "fleet"
        from ${tables.retiredUsernames}
        inner join ${tables.users}
          on ${and(eq(users.organisationId, retired.organisationId), eq(users.id, retired.userId))}
        left join ${tables.fleets} on ${eq(fleets.id, users.agentFleetId)}
        where ${retiredByAnother(org, name, userId)}
        limit 1
      `).pipe(
        Effect.map(([row]) =>
          row ? { ...row, active: row.active === true || row.active === 1 } : undefined,
        ),
      ),
    retiredName,
  };
}
