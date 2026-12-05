import { Effect, Schema } from "effect";
import { onBackend } from "./db/selected";
import { isAdministrator, type Member } from "./identity";
import { Repo } from "./github";
import { Version } from "./initiative-contract";
import { getInitiative } from "./initiatives";
import { problem } from "./problems";
import { postgresRows, sqliteRows } from "./stores/fleet-reads/queries";
import type { InitiativeWriteStore } from "./stores/initiative-writes/contract";
import { initiativeWritesPostgres } from "./stores/initiative-writes/postgres";
import { initiativeWritesSqlite } from "./stores/initiative-writes/sqlite";
import { readInitiativeCatalogue } from "./stores/initiative-repositories";
import { inArchivedBranch } from "./stores/initiative-reads/reads";

const Repository = Schema.Struct({ repository: Repo, fleetCheckoutEnabled: Schema.Boolean });
export const InitiativeRepositories = Schema.Struct({
  version: Version,
  items: Schema.Array(Repository),
});
export const UpdateInitiativeRepository = Schema.Struct({
  version: Version,
  fleetCheckoutEnabled: Schema.Boolean,
});

export const listInitiativeRepositories = Effect.fnUntraced(function* (member: Member, id: string) {
  const initiative = yield* getInitiative(member, id);
  const items = yield* onBackend({
    postgres: (db) => readInitiativeCatalogue(postgresRows(db), member.organisationId, id),
    sqlite: ({ db }) => readInitiativeCatalogue(sqliteRows(db), member.organisationId, id),
  });
  return { version: initiative.version, items };
});

type Change = typeof UpdateInitiativeRepository.Type | { version: number; remove: true };

export const changeInitiativeRepository = Effect.fnUntraced(function* (
  member: Member,
  id: string,
  repository: string,
  change: Change,
) {
  if (!isAdministrator(member))
    return yield* Effect.fail(
      problem(403, "Initiative repository settings require an organisation administrator."),
    );
  const name = repository.toLowerCase();
  if (name.endsWith("/.") || name.endsWith("/.."))
    return yield* Effect.fail(problem(400, "Invalid repository name."));
  const org = member.organisationId.toLowerCase();
  const initiative = id.toLowerCase();

  function write(store: InitiativeWriteStore) {
    return store.transaction(
      (edits) =>
        Effect.gen(function* () {
          yield* edits.requireAdmin(member);
          const catalogue = edits.repositories;
          const rows = yield* edits.rows(org);
          const row = rows.get(initiative)?.initiative;
          if (!row) return yield* Effect.fail(problem(404, "Initiative not found."));
          if (inArchivedBranch(row, rows))
            return yield* Effect.fail(
              problem(409, "Unarchive the initiative branch before editing."),
            );
          if (row.version !== change.version)
            return yield* Effect.fail(
              problem(409, "The initiative version is stale.", row.version),
            );
          if ("remove" in change) {
            if (yield* catalogue.linked(org, initiative, name))
              return yield* Effect.fail(
                problem(409, "Remove the repository from its projects first."),
              );
            yield* catalogue.remove(org, initiative, name);
          } else {
            yield* catalogue.set(org, initiative, name, change.fleetCheckoutEnabled);
          }
          yield* edits.updateInitiative(org, initiative, {});
          const items = yield* catalogue.list(org, initiative);
          return { version: row.version + 1, items };
        }),
      org,
    );
  }

  return yield* onBackend({
    postgres: (db) => write(initiativeWritesPostgres(db)),
    sqlite: (activity) => write(initiativeWritesSqlite(activity)),
  });
});
