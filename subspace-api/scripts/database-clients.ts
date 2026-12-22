/** Read-only PostgreSQL session evidence for a pinned API rollout. */
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { parseArgs } from "node:util";
import { Database, databaseLayer } from "../src/db";
import { classifyDatabaseClients, rolloutObservation } from "../src/db/rollout-clients";
import { databaseSelection } from "../src/db/settings";

const sessions = Effect.flatMap(Database, (db) =>
  db.execute<{ visible: boolean; clients: unknown }>(
    sql`
  SELECT pg_has_role(current_user, 'pg_read_all_stats', 'USAGE') AS visible,
    COALESCE((SELECT json_agg(json_build_object(
      'applicationName', application_name, 'clientAddress', host(client_addr), 'role', usename,
      'backendStart', to_char(backend_start AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
    ) ORDER BY backend_start, pid)
    FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid()
      AND (backend_type = 'client backend' OR backend_type IS NULL)), '[]'::json) AS clients
`,
    "objects",
  ),
);

async function main() {
  if (process.env.DATABASE_BACKEND === "sqlite") {
    console.error("Database client evidence requires PostgreSQL; SQLite has no server sessions.");
    return 1;
  }
  let url: string;
  try {
    const selected = databaseSelection(process.env);
    if (selected.backend !== "postgres") throw new Error();
    url = selected.url;
  } catch {
    console.error("Database clients unproved: PostgreSQL settings are missing or invalid.");
    return 1;
  }
  let evidence: unknown;
  let revision: string;
  let role: string;
  try {
    const { values } = parseArgs({
      options: {
        evidence: { type: "string" },
        revision: { type: "string" },
        "api-role": { type: "string" },
      },
    });
    if (!values.evidence || !values.revision || !values["api-role"]) throw new Error();
    const file = Bun.file(values.evidence);
    if (file.size > 256_000) throw new Error();
    evidence = await file.json();
    revision = values.revision;
    role = values["api-role"];
  } catch {
    console.error(
      "Database clients unproved: provide --evidence FILE --revision COMMIT --api-role ROLE.",
    );
    return 1;
  }
  let observed: ReturnType<typeof rolloutObservation>;
  try {
    observed = rolloutObservation(evidence, revision, Date.now());
  } catch (error) {
    console.error(
      `Database clients unproved: ${error instanceof Error ? error.message : "invalid rollout evidence"}`,
    );
    return 1;
  }
  let rows: unknown[];
  try {
    const [row] = await Effect.runPromise(
      sessions.pipe(Effect.provide(databaseLayer(url, 1)), Effect.timeout("15 seconds")),
    );
    if (!row?.visible || !Array.isArray(row.clients)) throw new Error();
    rows = row.clients;
    // The rollout must still be fresh after sampling the database.
    rolloutObservation(evidence, revision, Date.now());
  } catch {
    console.error(
      "Database clients unproved: session data is unreadable, lacks pg_read_all_stats visibility or the rollout evidence expired.",
    );
    return 1;
  }
  const result = classifyDatabaseClients(rows, revision, role, observed.pods);
  console.log(
    JSON.stringify({
      revision,
      digest: observed.digest,
      target: observed.target,
      rolloutObservedAt: observed.observedAt,
      observedAt: new Date().toISOString(),
      ...result,
    }),
  );
  if (!result.verified)
    console.error(
      "Database clients unproved: no clients were observed or at least one client could not be attributed to the pinned rollout.",
    );
  return result.verified ? 0 : 1;
}

process.exitCode = await main();
