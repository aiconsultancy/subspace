import { describe, expect, test } from "bun:test";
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
