/**
 * The installation's service identity switch, for the deployment workflow, never an API route:
 *
 *   bun scripts/service-identities.ts status    print {"available", "enabled", ...} as JSON
 *   bun scripts/service-identities.ts enable --verified-instances INSTANCE[,INSTANCE...]
 *   bun scripts/service-identities.ts disable   before any instance is rolled back past it
 *
 * enable refuses to run without --verified-instances: the deployment's own list of every API
 * instance and agent listener, loopback included, that it has proven runs this version or a later
 * one, and that no other serves the database. It records the list in the audit; it cannot check it.
 *
 * disable revokes every service identity's key and deactivates it, so re-enabling needs new keys;
 * on a database without the switch it does nothing. It reads the database settings as db:migrate does.
 */
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import { databaseSelection } from "../src/db/settings";
import {
  disableServiceIdentities,
  enableServiceIdentities,
  type ServiceSwitchStore,
  serviceSwitchStatus,
} from "../src/stores/service-switch/policy";
import { serviceSwitchStorePostgres } from "../src/stores/service-switch/postgres";
import { serviceSwitchStoreSqlite } from "../src/stores/service-switch/sqlite";

const commands: Record<string, (store: ServiceSwitchStore) => Effect.Effect<unknown, unknown>> = {
  status: (store: ServiceSwitchStore) => serviceSwitchStatus(store),
  enable: (store: ServiceSwitchStore) =>
    Effect.as(enableServiceIdentities(store, new Date(), verifiedInstances()), { enabled: true }),
  disable: (store: ServiceSwitchStore) => disableServiceIdentities(store, new Date()),
};

/** The instances the deployment verified, from --verified-instances; exits 2 without them. */
function verifiedInstances() {
  const at = process.argv.indexOf("--verified-instances");
  const listed = (at > 0 ? (process.argv[at + 1] ?? "") : "")
    .split(",")
    .map((instance) => instance.trim())
    .filter(Boolean);
  if (
    !listed.length ||
    listed.length > 100 ||
    listed.some((instance) => instance.length > 200 || [...instance].some((c) => c < " "))
  ) {
    console.error(
      "enable needs --verified-instances: every API instance and agent listener, loopback included, proven to run this version or later.",
    );
    process.exit(2);
  }
  return listed;
}

const name = process.argv[2];
if (!name || !(name in commands)) {
  console.error("Use: service-identities.ts status | enable | disable");
  process.exit(2);
}
const command = commands[name]!;

const run = (work: (store: ServiceSwitchStore) => Effect.Effect<unknown, unknown>) => {
  const database = databaseSelection(process.env);
  if (database.backend === "sqlite")
    return Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(openSqlite(database.path), (db) =>
          db.transaction((tx) => work(serviceSwitchStoreSqlite(tx))),
        ),
      ),
    );
  return Effect.runPromise(
    Effect.flatMap(Database, (db) =>
      db.transaction((tx) => work(serviceSwitchStorePostgres(tx))),
    ).pipe(Effect.provide(databaseLayer(database.url, 1))),
  );
};

try {
  console.log(JSON.stringify(await run(command)));
} catch (error) {
  console.error(
    `service-identities ${name} failed: ${error instanceof Error ? error.message : "see the database settings"}`,
  );
  process.exitCode = 1;
}
