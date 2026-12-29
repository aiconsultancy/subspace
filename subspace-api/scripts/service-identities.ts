/**
 * The installation's service identity switch, for the deployment workflow, never an API route.
 * See "Enabling service identities, and rolling back" in the API README.
 */
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import { databaseSelection } from "../src/db/settings";
import {
  disableServiceIdentities,
  retirementStatus,
  retireServiceIdentities,
  serviceSwitchFailure,
  type ServiceSwitchStore,
  serviceSwitchStatus,
} from "../src/stores/service-switch/policy";
import { serviceSwitchStorePostgres } from "../src/stores/service-switch/postgres";
import { serviceSwitchStoreSqlite } from "../src/stores/service-switch/sqlite";

const usage = `Use: service-identities.ts status | disable | enable

  status    print {"available", "enabled", "identities", "active", "activeKeys"} as JSON;
            "enabled": null, and exit 1, when the switch's row is missing
  disable   turn service identities off, revoke every service key and deactivate every
            service identity, in one transaction; a retry records nothing new. A missing
            switch row is put back off, everything is retired, and it exits 1
  retirement-status    read the locked switch state and retirement receipt
  retire ID PRIOR      deployment controller only, while fenced; PRIOR is a receipt or -
  enable    refused in this release

Keep service identities off unless every older or unverified API listener is proven unable
to serve this database or its serving copies (replicas, restores), loopback included.
Missing or stale evidence means off. Retire (disable) before any incompatible listener can
start, and repeat verification after a restore or rebind. A database or snapshot restore
can bring back an enabled switch with active keys: check status, and disable, before
serving a restored database. See "Enabling service identities, and rolling back" in the
API README.`;

const refusedEnable = `service-identities enable is refused: service identities stay off until the deployment
supplies verified proof that no older or unverified API listener can serve this database, which
this release cannot yet validate. See "Enabling service identities, and rolling back" in the API
README.`;

const name = process.argv[2];
if (name === "enable") {
  console.error(refusedEnable);
  process.exit(2);
}
if (name !== "status" && name !== "disable" && name !== "retire" && name !== "retirement-status") {
  console.error(usage);
  process.exit(2);
}

/** Runs work on the switch of the database the environment selects, as db:migrate does. */
const run = <A, E>(work: (store: ServiceSwitchStore) => Effect.Effect<A, E>) => {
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

const advice = {
  status: "Run disable to restore it, off.",
  disable: "It was put back off and every service identity retired; check how it went missing.",
};
try {
  if (name === "retire" || name === "retirement-status") {
    const [, , , id, prior] = process.argv;
    if (
      name === "retire" ? process.argv.length !== 5 || !id || !prior : process.argv.length !== 3
    ) {
      console.error(usage);
      process.exit(2);
    }
    const result =
      name === "retire"
        ? await run((store) =>
            retireServiceIdentities(store, id!, prior === "-" ? null : prior!, new Date()),
          )
        : await run(retirementStatus);
    console.log(JSON.stringify(result));
  } else {
    const result =
      name === "status"
        ? await run(serviceSwitchStatus)
        : await run((store) => disableServiceIdentities(store, new Date()));
    console.log(JSON.stringify(result));
    const failure = serviceSwitchFailure(result);
    if (failure) {
      console.error(`service-identities ${name}: ${failure}. ${advice[name]}`);
      process.exitCode = 1;
    }
  }
} catch (error) {
  if (name === "retire" || name === "retirement-status") {
    console.error("Service retirement unavailable");
    process.exit(1);
  }
  console.error(
    `service-identities ${name} failed: ${error instanceof Error ? error.message : "see the database settings"}`,
  );
  process.exitCode = 1;
}
