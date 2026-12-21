import { randomUUID } from "node:crypto";
import { Clock, Effect } from "effect";
import { onBackend } from "./db/selected";
import { heartbeatWith } from "./stores/api-instances/policy";
import { instanceStorePostgres } from "./stores/api-instances/postgres";
import { instanceStoreSqlite } from "./stores/api-instances/sqlite";

export { heartbeatSeconds } from "./stores/api-instances/policy";

/** This process's instance ID, for its heartbeat (`stores/api-instances/policy.ts`). */
const instanceId = randomUUID();

/** One heartbeat of this instance, run every `heartbeatSeconds` from start. */
export const instanceHeartbeat = Effect.flatMap(Clock.currentTimeMillis, (millis) =>
  onBackend({
    postgres: (db) =>
      db.transaction((tx) =>
        heartbeatWith(instanceStorePostgres(tx), instanceId, new Date(millis)),
      ),
    sqlite: ({ db }) =>
      db.transaction((tx) => heartbeatWith(instanceStoreSqlite(tx), instanceId, new Date(millis))),
  }),
);
