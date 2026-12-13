import { sql } from "drizzle-orm";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Effect } from "effect";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot, type SqliteDatabase } from "./db/sqlite";
import { isAdministrator, type Member } from "./identity";
import { byKey, page } from "./paging";
import { problem } from "./problems";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import { findFleetPostgres } from "./stores/fleet-lookup/postgres";
import { findFleetSqlite } from "./stores/fleet-lookup/sqlite";
import { loadInitiativeRowsPostgres } from "./stores/initiative-reads/postgres";
import {
  effectiveFleets,
  inArchivedBranch,
  type InitiativeRows,
} from "./stores/initiative-reads/reads";
import { loadInitiativeRowsSqlite } from "./stores/initiative-reads/sqlite";

type ReadRows = ReturnType<typeof postgresRows>;
type Query = { readonly limit?: number; readonly cursor?: string };
type Listed = { repository: string; initiativeId: string };
type Linked = { repository: string; id: string; key: string; name: string; initiativeId: string };

export const fleetRepositoriesForbidden =
  "A fleet's repositories are available to its agents and organisation administrators.";

const idList = (ids: readonly string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

/** The repositories on the initiatives' own lists. */
const listedRepositories = (organisationId: string, initiatives: readonly string[]) =>
  sql`select repository, initiative_id as "initiativeId" from initiative_repositories
    where organisation_id = ${organisationId} and initiative_id in (${idList(initiatives)})`;

/** The repositories the initiatives' unarchived projects link, with those projects. */
const linkedRepositories = (organisationId: string, initiatives: readonly string[]) =>
  sql`select r.repository, p.id, p.key, p.name, p.initiative_id as "initiativeId"
    from project_repositories r join projects p
      on p.organisation_id = r.organisation_id and p.id = r.project_id
    where r.organisation_id = ${organisationId} and p.archived_at is null
      and p.initiative_id in (${idList(initiatives)})`;

type Named = { readonly id: string; readonly name: string };
const byName = byKey<Named>(({ name }) => name);
const byId = byKey<Named>(({ id }) => id);
const byNameThenId = (left: Named, right: Named) => byName(left, right) || byId(left, right);

/**
 * Each repository once, in name order, with the fleet's initiatives and projects that bring it in.
 * `initiatives` holds only the fleet's own, so a link to any other initiative names no initiative.
 */
function groupRepositories(
  initiatives: readonly Named[],
  listed: readonly Listed[],
  linked: readonly Linked[],
) {
  const names = new Map(initiatives.map(({ id, name }) => [id.toLowerCase(), name]));
  const repositories = new Map<
    string,
    { initiatives: Map<string, string>; projects: Map<string, Linked> }
  >();
  const entry = (repository: string) => {
    let sources = repositories.get(repository);
    if (!sources) {
      sources = { initiatives: new Map(), projects: new Map() };
      repositories.set(repository, sources);
    }
    return sources;
  };
  const addInitiative = (repository: string, initiativeId: string) => {
    const id = initiativeId.toLowerCase();
    const name = names.get(id);
    if (name !== undefined) entry(repository).initiatives.set(id, name);
  };
  for (const { repository, initiativeId } of listed) addInitiative(repository, initiativeId);
  for (const link of linked) {
    addInitiative(link.repository, link.initiativeId);
    entry(link.repository).projects.set(link.id.toLowerCase(), link);
  }

  return [...repositories]
    .map(([repository, sources]) => ({
      repository,
      url: `https://github.com/${repository}`,
      initiatives: [...sources.initiatives].map(([id, name]) => ({ id, name })).sort(byNameThenId),
      projects: [...sources.projects.values()]
        .map(({ id, key, name, initiativeId }) => ({
          id: id.toLowerCase(),
          key,
          name,
          initiativeId: initiativeId.toLowerCase(),
        }))
        .sort(byKey(({ key }) => key)),
    }))
    .sort(byKey(({ repository }) => repository));
}

/**
 * One page of the repositories a fleet works on. An initiative is the fleet's when the fleet is in
 * its nearest nonempty set of fleet assignments, its own or an ancestor's, and neither it nor an
 * ancestor is archived. A repository counts when one of those initiatives lists it or one of their
 * unarchived projects links it.
 */
function fleetRepositoriesWith<F, I>(
  member: Member,
  query: Query,
  fleet: Effect.Effect<{ readonly id: string } | undefined, F>,
  initiatives: Effect.Effect<InitiativeRows, I>,
  read: ReadRows,
) {
  return Effect.gen(function* () {
    const target = yield* fleet;
    if (!target) return yield* Effect.fail(problem(404, "Fleet not found."));
    const fleetId = target.id.toLowerCase();
    if (!isAdministrator(member) && member.agentFleetId?.toLowerCase() !== fleetId)
      return yield* Effect.fail(problem(403, fleetRepositoriesForbidden));

    const organisationId = member.organisationId.toLowerCase();
    const rows = yield* initiatives;
    const owned = [...rows.values()]
      .map(({ initiative }) => initiative)
      .filter(
        (row) =>
          effectiveFleets(row, rows).some((id) => id.toLowerCase() === fleetId) &&
          !inArchivedBranch(row, rows),
      );
    const ownedIds = owned.map(({ id }) => id);
    const [listed, linked] = ownedIds.length
      ? yield* Effect.all([
          read<Listed>(listedRepositories(organisationId, ownedIds)),
          read<Linked>(linkedRepositories(organisationId, ownedIds)),
        ])
      : [[], []];

    return yield* page(
      groupRepositories(owned, listed, linked),
      { list: "fleetRepositories", organisationId, fleetId },
      ({ repository }) => repository,
      query.limit,
      query.cursor,
    );
  });
}

const readOnly = { isolationLevel: "repeatable read", accessMode: "read only" } as const;

export function fleetRepositoriesPostgres(
  db: EffectPgDatabase,
  member: Member,
  reference: string,
  query: Query,
) {
  return db.transaction(
    (tx) =>
      fleetRepositoriesWith(
        member,
        query,
        findFleetPostgres(tx, member.organisationId, reference).pipe(Effect.map(([row]) => row)),
        loadInitiativeRowsPostgres(tx, member.organisationId),
        postgresRows(tx),
      ),
    readOnly,
  );
}

export function fleetRepositoriesSqlite(
  db: SqliteDatabase,
  member: Member,
  reference: string,
  query: Query,
) {
  const organisationId = member.organisationId.toLowerCase();
  return sqliteReadSnapshot(
    db.transaction((tx) =>
      fleetRepositoriesWith(
        member,
        query,
        findFleetSqlite(tx, organisationId, reference).pipe(Effect.map(([row]) => row)),
        loadInitiativeRowsSqlite(tx, organisationId),
        sqliteRows(tx),
      ),
    ),
  );
}

/** The repositories a fleet works on, by fleet ID or slug, for its agents and administrators. */
export const fleetRepositories = (member: Member, reference: string, query: Query) =>
  onBackend({
    postgres: (db) => fleetRepositoriesPostgres(db, member, reference, query),
    sqlite: ({ db }) => fleetRepositoriesSqlite(db, member, reference, query),
  });
