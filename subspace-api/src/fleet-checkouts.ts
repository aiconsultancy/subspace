import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { onBackend } from "./db/selected";
import { sqliteReadSnapshot } from "./db/sqlite";
import * as sqlite from "./db/sqlite-schema";
import type { Member } from "./identity";
import { problem } from "./problems";
import * as postgres from "./schema";
import { loadInitiativeRowsPostgres } from "./stores/initiative-reads/postgres";
import {
  fleetAgentOf,
  inArchivedBranch,
  type InitiativeRows,
} from "./stores/initiative-reads/reads";
import { loadInitiativeRowsSqlite } from "./stores/initiative-reads/sqlite";

type CheckoutTables = Pick<typeof postgres | typeof sqlite, "projectRepositories" | "projects">;

function fleetRepositories(
  { projectRepositories, projects }: CheckoutTables,
  organisationId: string,
  initiativeIds: string[],
) {
  return {
    project: and(
      eq(projects.id, projectRepositories.projectId),
      eq(projects.organisationId, projectRepositories.organisationId),
    ),
    enabled: and(
      eq(projectRepositories.organisationId, organisationId),
      eq(projectRepositories.fleetCheckoutEnabled, true),
      inArray(projects.initiativeId, initiativeIds),
      isNull(projects.archivedAt),
    ),
  };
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
          checkoutsFor(member, loadInitiativeRowsPostgres(tx, member.organisationId), (ids) => {
            const filter = fleetRepositories(postgres, member.organisationId, ids);
            return tx
              .selectDistinct({ repository: postgres.projectRepositories.repository })
              .from(postgres.projectRepositories)
              .innerJoin(postgres.projects, filter.project)
              .where(filter.enabled)
              .orderBy(postgres.projectRepositories.repository);
          }),
        { isolationLevel: "repeatable read", accessMode: "read only" },
      ),
    sqlite: ({ db }) =>
      sqliteReadSnapshot(
        db.transaction((tx) => {
          const organisation = member.organisationId.toLowerCase();
          return checkoutsFor(member, loadInitiativeRowsSqlite(tx, organisation), (ids) => {
            const filter = fleetRepositories(sqlite, organisation, ids);
            return tx
              .selectDistinct({ repository: sqlite.projectRepositories.repository })
              .from(sqlite.projectRepositories)
              .innerJoin(sqlite.projects, filter.project)
              .where(filter.enabled)
              .orderBy(sqlite.projectRepositories.repository);
          });
        }),
      ),
  });
});
