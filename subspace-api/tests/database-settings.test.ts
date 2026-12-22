import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { databaseSelection, databaseSettings } from "../src/db/settings";

describe("database selection", () => {
  const url = "postgresql://example@localhost/example";
  const path = "/var/lib/subspace/api.sqlite";

  test("defaults to PostgreSQL with its existing URL and pool settings", () => {
    expect(databaseSettings({ DATABASE_URL: url })).toEqual({
      backend: "postgres",
      url,
      poolSize: 10,
    });
    expect(
      databaseSettings({
        DATABASE_BACKEND: "postgres",
        DATABASE_URL: url,
        DATABASE_POOL_SIZE: "24",
      }),
    ).toEqual({ backend: "postgres", url, poolSize: 24 });
    expect(() => databaseSettings({ DATABASE_URL: url, DATABASE_POOL_SIZE: "1" })).toThrow(
      "DATABASE_POOL_SIZE",
    );
  });

  test("labels the API pool with an exact deployment revision without changing command settings", () => {
    const revision = "a".repeat(40);
    const env = { DATABASE_URL: url, SUBSPACE_API_REVISION: revision };
    expect(databaseSettings(env)).toEqual({
      backend: "postgres",
      url,
      poolSize: 10,
      applicationName: `subspace-api/${revision}`,
    });
    expect(databaseSelection(env)).toEqual({ backend: "postgres", url });
    for (const invalid of [
      "",
      "main",
      revision.toUpperCase(),
      revision + "\n",
      revision.slice(1),
    ]) {
      expect(() => databaseSettings({ ...env, SUBSPACE_API_REVISION: invalid })).toThrow(
        "SUBSPACE_API_REVISION",
      );
    }
  });

  test("uses an absolute file only when SQLite is selected explicitly", () => {
    expect(databaseSettings({ DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: path })).toEqual({
      backend: "sqlite",
      path,
    });
    expect(() => databaseSettings({})).toThrow("DATABASE_URL is required");
    expect(() => databaseSettings({ DATABASE_BACKEND: "sqlite" })).toThrow("SQLITE_DATABASE_PATH");
    expect(() =>
      databaseSettings({ DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: "api.sqlite" }),
    ).toThrow("SQLITE_DATABASE_PATH");
    expect(() => databaseSettings({ DATABASE_BACKEND: "other", DATABASE_URL: url })).toThrow(
      "DATABASE_BACKEND",
    );
  });

  test("keeps PostgreSQL command selection independent of the API's pool size", () => {
    expect(databaseSelection({ DATABASE_URL: url, DATABASE_POOL_SIZE: "invalid" })).toEqual({
      backend: "postgres",
      url,
    });
  });

  test("refuses conflicting settings without disclosing their values", () => {
    const hiddenUrl = "postgresql://private-user:private-password@localhost/example";
    expect(() =>
      databaseSettings({
        DATABASE_BACKEND: "sqlite",
        DATABASE_URL: hiddenUrl,
        SQLITE_DATABASE_PATH: path,
      }),
    ).toThrow(/^DATABASE_URL is not valid with DATABASE_BACKEND=sqlite\.$/);
    expect(() =>
      databaseSettings({
        DATABASE_BACKEND: "sqlite",
        DATABASE_POOL_SIZE: "24",
        SQLITE_DATABASE_PATH: path,
      }),
    ).toThrow("DATABASE_POOL_SIZE");
    expect(() => databaseSettings({ DATABASE_URL: url, SQLITE_DATABASE_PATH: path })).toThrow(
      "SQLITE_DATABASE_PATH",
    );
    expect(() => databaseSettings({ SQLITE_DATABASE_PATH: path })).toThrow("SQLITE_DATABASE_PATH");
  });
});

test.skipIf(!process.env.TEST_DATABASE_URL)(
  "PostgreSQL receives the API revision in place of the URL label",
  async () => {
    const url = new URL(process.env.TEST_DATABASE_URL!);
    url.searchParams.set("application_name", "fixture");
    const revision = "b".repeat(40);
    for (const supplied of [undefined, revision]) {
      const settings = databaseSettings({
        DATABASE_URL: url.href,
        SUBSPACE_API_REVISION: supplied,
      });
      if (settings.backend !== "postgres") throw new Error("Expected PostgreSQL");
      const [row] = await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db.execute<{ label: string }>(
            sql`SELECT current_setting('application_name') AS label`,
            "objects",
          ),
        ).pipe(
          Effect.provide(databaseLayer(settings.url, settings.poolSize, settings.applicationName)),
        ),
      );
      expect(row?.label).toBe(supplied ? `subspace-api/${revision}` : "fixture");
    }
  },
);
