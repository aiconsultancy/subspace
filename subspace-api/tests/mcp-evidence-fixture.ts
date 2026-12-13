import { Database as Sqlite } from "bun:sqlite";
import { Effect } from "effect";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import { Storage, storage } from "../src/storage";
import { purgeUploadsPostgres } from "../src/stores/upload-cleanup/postgres";
import { purgeUploadsSqlite } from "../src/stores/upload-cleanup/sqlite";
import { isolatedDatabase, startApi } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

export async function mcpEvidenceFixture(engine: "sqlite" | "postgres") {
  const db =
    engine === "sqlite" ? await isolatedSqliteDatabase() : await isolatedDatabase("mcp_evidence");
  const directory = await mkdtemp(join(tmpdir(), "mcp-evidence-"));
  const store = storage({ STORAGE_PATH: directory });
  const drop = async () => {
    await db.drop();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const api = await startApi(
      "url" in db ? db.url : undefined,
      {
        AUTH_PROVIDERS: "dev",
        ENABLE_DEV_AUTH: "true",
        ...("path" in db && { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: db.path }),
      },
      undefined,
      store,
      crypto.getRandomValues(new Uint8Array(32)),
    );
    return {
      ...api,
      store,
      blobNames: async () => (await readdir(directory)).sort(),
      async rows<T extends Record<string, unknown>>(statement: string, issueId: string) {
        if ("url" in db) return (await db.client.query<T>(statement, [issueId])).rows;
        using client = new Sqlite(db.path, { readonly: true });
        return client.query<T, { $1: string }>(statement).all({ $1: issueId });
      },
      async execute(statement: string, ...params: (number | string)[]) {
        if ("url" in db) {
          await db.client.query(statement, params);
          return;
        }
        using client = new Sqlite(db.path);
        client
          .query(statement)
          .run(Object.fromEntries(params.map((value, i) => [`$${i + 1}`, value])));
      },
      async trackIssueTouches() {
        const table = "CREATE TABLE evidence_test_touches (issue_id text NOT NULL);";
        const insert = "INSERT INTO evidence_test_touches VALUES (NEW.id);";
        if ("url" in db) {
          await db.client.query(`
            ${table}
            CREATE FUNCTION log_evidence_test_touch() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN ${insert} RETURN NEW; END; $$;
            CREATE TRIGGER evidence_test_touch AFTER UPDATE OF last_activity_at ON issues
              FOR EACH ROW EXECUTE FUNCTION log_evidence_test_touch();
          `);
        } else {
          using client = new Sqlite(db.path);
          client.exec(`
            ${table}
            CREATE TRIGGER evidence_test_touch AFTER UPDATE OF last_activity_at ON issues
              BEGIN ${insert} END;
          `);
        }
      },
      purge() {
        const sweep: Effect.Effect<void, unknown, Storage> =
          "url" in db
            ? Effect.flatMap(Database, purgeUploadsPostgres).pipe(
                Effect.provide(databaseLayer(db.url, 2)),
              )
            : Effect.scoped(Effect.flatMap(openSqlite(db.path), purgeUploadsSqlite));
        return Effect.runPromise(sweep.pipe(Effect.provideService(Storage, store)));
      },
      async close() {
        try {
          await api.close();
        } finally {
          await drop();
        }
      },
    };
  } catch (error) {
    await drop();
    throw error;
  }
}
