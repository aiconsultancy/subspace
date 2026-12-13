import { Database as Sqlite, type SQLQueryBindings } from "bun:sqlite";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { SQLiteDialect } from "drizzle-orm/sqlite-core";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { storage } from "../src/storage";
import { isolatedDatabase, startApi } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

export async function openProjectEvidenceFixture(engine: "sqlite" | "postgres") {
  const database =
    engine === "sqlite"
      ? await isolatedSqliteDatabase()
      : await isolatedDatabase("project_evidence");
  const directory = await mkdtemp(join(tmpdir(), "project-evidence-"));
  const sqlite = "path" in database ? new Sqlite(database.path) : null;
  const drop = async () => {
    sqlite?.close();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  };
  try {
    const api = await startApi(
      "url" in database ? database.url : undefined,
      {
        AUTH_PROVIDERS: "dev",
        ENABLE_DEV_AUTH: "true",
        ...("path" in database && {
          DATABASE_BACKEND: "sqlite",
          SQLITE_DATABASE_PATH: database.path,
        }),
      },
      undefined,
      storage({ STORAGE_PATH: join(directory, "blobs") }),
      crypto.getRandomValues(new Uint8Array(32)),
    );
    return {
      ...api,
      async query<T extends object = Record<string, unknown>>(statement: SQL): Promise<T[]> {
        if ("client" in database) {
          const query = new PgDialect().sqlToQuery(statement);
          return (await database.client.query<T>(query.sql, query.params)).rows;
        }
        const query = new SQLiteDialect().sqlToQuery(statement);
        return sqlite!
          .query<T, SQLQueryBindings[]>(query.sql)
          .all(...(query.params as SQLQueryBindings[]));
      },
      async evidenceAt(id: string, time: Date) {
        // PostgreSQL continuations must retain the part of the timestamp a JS Date drops.
        if ("client" in database) {
          await database.client.query(
            "update issue_evidence set created_at = $1::timestamptz + interval '456 microseconds' where id = $2",
            [time, id],
          );
        } else {
          sqlite!
            .query("update issue_evidence set created_at = $1 where id = $2")
            .run(time.getTime(), id);
        }
      },
      async scopeOrganisation(userId: string) {
        const sql = `update organisations set initiative_access_mode = 'scoped'
          where id = (select organisation_id from users where id = $1)`;
        if ("client" in database) await database.client.query(sql, [userId]);
        else sqlite!.query(sql).run(userId);
      },
      async close() {
        await api.close();
        await drop();
      },
    };
  } catch (error) {
    await drop();
    throw error;
  }
}
