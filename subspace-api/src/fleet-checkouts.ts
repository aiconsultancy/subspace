import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import type { Member } from "./identity";
import { problem } from "./problems";
import { loadInitiativeRowsPostgres } from "./stores/initiative-reads/postgres";
import {
  fleetAgentOf,
  inArchivedBranch,
  type InitiativeRows,
} from "./stores/initiative-reads/reads";
import { loadInitiativeRowsSqlite } from "./stores/initiative-reads/sqlite";

function checkoutRepositories(organisationId: string, initiatives: string[]) {
  return sql`select distinct repository from initiative_repositories
    where organisation_id = ${organisationId} and fleet_checkout_enabled
      and initiative_id in (${sql.join(
        initiatives.map((id) => sql`${id}`),
        sql`, `,
      )})
    order by repository`;
}

function checkoutsFor<E, F>(
  member: Member,
  initiatives: Effect.Effect<InitiativeRows, E>,
  read: (ids: string[]) => Effect.Effect<readonly { repository: string }[], F>,
) {
  return Effect.gen(function* () {
    const rows = yield* initiatives;
    const ids = [...rows.values()]
      .map(({ initiative }) => initiative)
      .filter((row) => fleetAgentOf(member, row, rows) && !inArchivedBranch(row, rows))
      .map(({ id }) => id);
    if (!ids.length) return { repositories: [] };
    const enabled = yield* read(ids);
    return { repositories: enabled.map(({ repository }) => repository) };
  });
}

export const listFleetCheckouts = Effect.fnUntraced(function* (member: Member) {
  if (member.agentRank !== "rearAdmiral" || !member.agentFleetId)
    return yield* Effect.fail(
      problem(403, "Fleet checkout lists require the fleet's rear admiral."),
    );

  return yield* onBackend({
    postgres: (db) =>
      db.transaction(
        (tx) =>
          checkoutsFor(member, loadInitiativeRowsPostgres(tx, member.organisationId), (ids) =>
            tx.execute<{ repository: string }>(
              checkoutRepositories(member.organisationId, ids),
              "objects",
            ),
          ),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) => {
          const organisation = member.organisationId.toLowerCase();
          return checkoutsFor(member, loadInitiativeRowsSqlite(tx, organisation), (ids) =>
            tx.all<{ repository: string }>(checkoutRepositories(organisation, ids)),
          );
        }),
      ),
  });
});
