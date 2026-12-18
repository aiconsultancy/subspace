import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { Effect, Exit, Fiber, type Scope } from "effect";
import { openSqlite, SqliteError, type SqliteDatabase } from "../src/db/sqlite";
import { migrateSqlite, sqliteMigrationStatus } from "../src/db/sqlite-migrations";

type Migration = readonly [name: string, statements: string];

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const migrationModule = fileURLToPath(new URL("../src/db/sqlite-migrations.ts", import.meta.url));

const items: Migration = [
  "20261201000000_items",
  "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
];
const notes: Migration = [
  "20261202000000_notes",
  "CREATE TABLE notes (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL REFERENCES items (id));",
];
const colours: Migration = ["20261203000000_colours", "ALTER TABLE items ADD COLUMN colour TEXT;"];
const broken: Migration = [
  "20261204000000_broken",
  [
    "CREATE TABLE partial (id INTEGER);",
    "--> statement-breakpoint",
    "INSERT INTO partial VALUES (1);",
    "--> statement-breakpoint",
    "SELECT * FROM missing_table;",
  ].join("\n"),
];
const slow: Migration = [
  "20261205000000_bulk_rows",
  [
    "CREATE TABLE bulk (value INTEGER NOT NULL);",
    "--> statement-breakpoint",
    "WITH RECURSIVE counter(value) AS (SELECT 1 UNION ALL SELECT value + 1 FROM counter WHERE value < 12000000)",
    "INSERT INTO bulk (value) SELECT value FROM counter;",
  ].join("\n"),
];
const itemsNullable: Migration = [
  "20261206000000_nullable_items",
  "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);",
];
const cascadingNotes: Migration = [
  "20261207000000_cascading_notes",
  "CREATE TABLE notes (id INTEGER PRIMARY KEY, item_id INTEGER NOT NULL, CONSTRAINT notes_item_fk FOREIGN KEY (item_id) REFERENCES items (id) ON DELETE CASCADE);",
];
// The statements drizzle-kit 1.0.0-rc.5 emits to make `items.label` NOT NULL: it rebuilds the table that `notes` references.
const requireItemLabel: Migration = [
  "20261208000000_require_item_label",
  [
    "PRAGMA foreign_keys=OFF;",
    "--> statement-breakpoint",
    "CREATE TABLE `__new_items` (`id` integer PRIMARY KEY, `label` text NOT NULL);",
    "--> statement-breakpoint",
    "INSERT INTO `__new_items`(`id`, `label`) SELECT `id`, `label` FROM `items`;",
    "--> statement-breakpoint",
    "DROP TABLE `items`;",
    "--> statement-breakpoint",
    "ALTER TABLE `__new_items` RENAME TO `items`;",
    "--> statement-breakpoint",
    "PRAGMA foreign_keys=ON;",
  ].join("\n"),
];
const dropItems: Migration = ["20261209000000_drop_items", "DROP TABLE items;"];

async function withDirectory<T>(use: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "subspace-sqlite-"));
  try {
    return await use(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeMigrations(folder: string, migrations: readonly Migration[]) {
  for (const [name, statements] of migrations) {
    await mkdir(join(folder, name), { recursive: true });
    await writeFile(join(folder, name, "migration.sql"), statements);
  }
}

function inspect<T>(path: string, statement: string): T[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query(statement).all() as T[];
  } finally {
    db.close();
  }
}

function ledger(path: string): string[] {
  return inspect<{ name: string }>(path, "SELECT name FROM __drizzle_migrations ORDER BY name").map(
    (row) => row.name,
  );
}

function labels(path: string): string[] {
  return inspect<{ label: string }>(path, "SELECT label FROM items ORDER BY id").map(
    (row) => row.label,
  );
}

const migrate = (path: string, folder: string) => Effect.runPromise(migrateSqlite(path, folder));
const status = (path: string, folder: string) =>
  Effect.runPromise(sqliteMigrationStatus(path, folder));
const failure = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(Effect.flip(effect));
const runScoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));
const failureScoped = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.flip(Effect.scoped(effect)));

function insertLabel(path: string, label: string) {
  return runScoped(
    Effect.gen(function* () {
      const db: SqliteDatabase = yield* openSqlite(path);
      yield* db.run(sql`INSERT INTO items (label) VALUES (${label})`);
    }),
  );
}

function seedItemWithNote(path: string) {
  const db = new Database(path);
  try {
    db.run("PRAGMA foreign_keys = ON");
    db.run("INSERT INTO items (id, label) VALUES (1, 'kept')");
    db.run("INSERT INTO notes (id, item_id) VALUES (1, 1)");
  } finally {
    db.close();
  }
}

// Each hook patches the migration process's SQLite queries and reports its progress over IPC.
const migrationHooks = {
  // Reports "ready", waits for "start", then reports "contended" when its transaction finds the
  // write lock held.
  lock: `Database.prototype.query = function (statement) {
  if (statement === "BEGIN IMMEDIATE") {
    const { timeout } = query.call(this, "PRAGMA busy_timeout").get();
    query.call(this, "PRAGMA busy_timeout = 0").run();
    try {
      query.call(this, statement).run();
      throw new Error("The write lock did not block the migration transaction.");
    } catch (error) {
      if (error.code !== "SQLITE_BUSY") throw error;
      process.send("contended");
    } finally {
      query.call(this, "PRAGMA busy_timeout = " + timeout).run();
    }
  }
  return query.call(this, statement);
};
const start = new Promise((resolve) => process.once("message", resolve));
process.send("ready");
await start;`,
  // Reports "started" as the bulk insert begins. If the insert finishes before the test kills the
  // process, it waits inside the transaction for the kill, so the migration is never recorded.
  bulk: `Database.prototype.query = function (statement) {
  const prepared = query.call(this, statement);
  if (statement.includes("INSERT INTO bulk")) {
    const all = prepared.all;
    prepared.all = function (...params) {
      process.send("started");
      all.apply(this, params);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    };
  }
  return prepared;
};`,
};

function migrationProgram(path: string, folder: string, hook: keyof typeof migrationHooks) {
  return `
import { Database } from "bun:sqlite";
import { Effect } from "effect";
import { migrateSqlite } from ${JSON.stringify(migrationModule)};
const query = Database.prototype.query;
${migrationHooks[hook]}
const code = await Effect.runPromise(
  migrateSqlite(${JSON.stringify(path)}, ${JSON.stringify(folder)}).pipe(
    Effect.match({
      onSuccess: () => 0,
      onFailure: (error) => {
        console.log(error.reason);
        return 1;
      },
    }),
  ),
);
process.exit(code);
`;
}

function startMigration(program: string) {
  const signals = {
    ready: Promise.withResolvers<void>(),
    contended: Promise.withResolvers<void>(),
    started: Promise.withResolvers<void>(),
  };
  const child = Bun.spawn([process.execPath, "-e", program], {
    cwd: packageRoot,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20000,
    killSignal: "SIGKILL",
    ipc(message: keyof typeof signals) {
      signals[message].resolve();
    },
  });
  const result = Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]).then(([stdout, , exitCode]) => ({ exitCode, stdout: stdout.trim() }));
  const waitFor = (signal: keyof typeof signals) =>
    Promise.race([
      signals[signal].promise,
      result.then(({ exitCode, stdout }) => {
        throw new Error(
          `The migration process exited with code ${exitCode} before it reported "${signal}": ${stdout}`,
        );
      }),
    ]);
  return { child, waitFor, result };
}

describe("SQLite file lifecycle", () => {
  test("an ordinary open of an absent file fails and creates nothing", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const error = await failureScoped(openSqlite(path));
      expect(error).toBeInstanceOf(SqliteError);
      expect(error.reason).toBe("Missing");
      expect(await readdir(dir)).toEqual([]);
    });
  });

  test("migrating an absent file creates it, and the database reopens with its rows", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, notes]);
      await migrate(path, folder);
      await insertLabel(path, "kept");
      expect(labels(path)).toEqual(["kept"]);
      expect(ledger(path)).toEqual([items[0], notes[0]]);
    });
  });

  test("repeating a migration keeps rows and applies only the new migrations", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, notes]);
      await migrate(path, folder);
      await insertLabel(path, "kept");
      await migrate(path, folder);
      expect(labels(path)).toEqual(["kept"]);
      expect(ledger(path)).toEqual([items[0], notes[0]]);

      await writeMigrations(folder, [colours]);
      await migrate(path, folder);
      expect(labels(path)).toEqual(["kept"]);
      expect(ledger(path)).toEqual([items[0], notes[0], colours[0]]);
    });
  });

  test("a failed run records nothing and its diagnostics omit SQL and paths", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, broken]);
      const error = await failure(migrateSqlite(path, folder));
      expect(error.reason).toBe("MigrationFailed");
      const diagnostics = `${String(error)} ${JSON.stringify(error)}`;
      expect(diagnostics).not.toContain(path);
      expect(diagnostics).not.toContain("missing_table");
      expect(
        inspect<{ name: string }>(path, "SELECT name FROM sqlite_master WHERE type = 'table'"),
      ).toEqual([]);
      expect(await status(path, folder)).toEqual({ pending: 2, unknown: 0 });
    });
  }, 20000);

  test("a rebuild of a table that another table references keeps the referencing rows", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [itemsNullable, cascadingNotes]);
      await migrate(path, folder);
      seedItemWithNote(path);
      await writeMigrations(folder, [requireItemLabel]);
      await migrate(path, folder);
      expect(inspect<{ n: number }>(path, "SELECT count(*) AS n FROM notes")[0]?.n).toBe(1);
      expect(labels(path)).toEqual(["kept"]);
      expect(ledger(path)).toEqual([itemsNullable[0], cascadingNotes[0], requireItemLabel[0]]);
    });
  });

  test("a migration that leaves a row without its referenced parent fails and records nothing", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [itemsNullable, cascadingNotes]);
      await migrate(path, folder);
      seedItemWithNote(path);
      await writeMigrations(folder, [dropItems]);
      expect((await failure(migrateSqlite(path, folder))).reason).toBe("MigrationFailed");
      expect(ledger(path)).toEqual([itemsNullable[0], cascadingNotes[0]]);
      expect(inspect<{ n: number }>(path, "SELECT count(*) AS n FROM notes")[0]?.n).toBe(1);
      expect(labels(path)).toEqual(["kept"]);
    });
  });

  test("a migration interrupted by a killed process records nothing and the next run applies it", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, slow]);
      const migration = startMigration(migrationProgram(path, folder, "bulk"));
      try {
        await migration.waitFor("started");
      } finally {
        migration.child.kill(9);
        await migration.result;
      }
      expect(migration.child.signalCode).toBe("SIGKILL");

      expect(await status(path, folder)).toEqual({ pending: 2, unknown: 0 });
      await migrate(path, folder);
      expect(await status(path, folder)).toEqual({ pending: 0, unknown: 0 });
      expect(inspect<{ n: number }>(path, "SELECT count(*) AS n FROM bulk")[0]?.n).toBe(12000000);
    });
  }, 60000);

  test("a second process waits for the migration lock and applies the migration once", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, colours]);
      const holder = new Database(path, { create: true });
      const migrations: ReturnType<typeof startMigration>[] = [];

      try {
        holder.run("PRAGMA journal_mode = WAL");
        const program = migrationProgram(path, folder, "lock");
        migrations.push(startMigration(program));
        migrations.push(startMigration(program));
        await Promise.all(migrations.map((migration) => migration.waitFor("ready")));
        holder.run("BEGIN IMMEDIATE");
        try {
          for (const { child } of migrations) child.send("start");
          // Release the lock only after both migration connections observe SQLITE_BUSY
          // at their transaction boundary. Their real attempt uses the driver's timeout.
          await Promise.all(migrations.map((migration) => migration.waitFor("contended")));
        } finally {
          holder.run("ROLLBACK");
        }
        expect(await Promise.all(migrations.map(({ result }) => result))).toEqual([
          { exitCode: 0, stdout: "" },
          { exitCode: 0, stdout: "" },
        ]);
        expect(ledger(path)).toEqual([items[0], colours[0]]);
      } finally {
        holder.close();
        for (const { child } of migrations) {
          if (child.exitCode === null) child.kill();
        }
        await Promise.all(migrations.map(({ result }) => result));
      }
    });
  }, 60000);

  test("a migration reports a locked database and changes nothing", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      const holder = new Database(path, { create: true });
      holder.run("PRAGMA journal_mode = WAL");
      holder.run("BEGIN IMMEDIATE");
      let reason: string | undefined;
      try {
        reason = (await failure(migrateSqlite(path, folder))).reason;
      } finally {
        holder.run("ROLLBACK");
        holder.close();
      }
      expect(reason).toBe("Locked");
      expect(await status(path, folder)).toEqual({ pending: 1, unknown: 0 });
    });
  }, 30000);

  test("a migrations folder that cannot be read creates no database", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const error = await failure(migrateSqlite(path, join(dir, "missing-folder")));
      expect(error.reason).toBe("MigrationsUnreadable");
      expect(existsSync(path)).toBe(false);
    });
  });

  test("an empty migrations folder is not a usable database schema", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await mkdir(folder);

      expect((await failure(migrateSqlite(path, folder))).reason).toBe("MigrationsUnreadable");
      expect(existsSync(path)).toBe(false);
    });
  });

  test("an absent file is missing for status and an existing file with no migrations is pending", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, notes]);
      const missing = await failure(sqliteMigrationStatus(path, folder));
      expect(missing.reason).toBe("Missing");
      expect(existsSync(path)).toBe(false);

      await writeFile(path, "");
      expect(await status(path, folder)).toEqual({ pending: 2, unknown: 0 });
      expect((await readFile(path)).length).toBe(0);
    });
  });

  test("status reports pending migrations and migrations the folder no longer has", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, notes]);
      await migrate(path, folder);
      expect(await status(path, folder)).toEqual({ pending: 0, unknown: 0 });

      await writeMigrations(folder, [colours]);
      expect(await status(path, folder)).toEqual({ pending: 1, unknown: 0 });

      const older = join(dir, "older");
      await writeMigrations(older, [items]);
      expect(await status(path, older)).toEqual({ pending: 0, unknown: 1 });
    });
  });

  test("migrate refuses an unrecognised history without applying pending migrations", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const applied = join(dir, "applied");
      const local = join(dir, "local");
      await writeMigrations(applied, [items, notes]);
      await writeMigrations(local, [items, colours]);
      await migrate(path, applied);

      const refused = await failure(migrateSqlite(path, local));
      expect(refused.reason).toBe("MigrationsUnknown");
      expect(ledger(path)).toEqual([items[0], notes[0]]);
    });
  });

  test("status leaves an existing database byte for byte unchanged", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, notes]);
      await migrate(path, folder);
      const before = await readFile(path);
      await writeMigrations(folder, [colours]);
      await status(path, folder);
      expect((await readFile(path)).equals(before)).toBe(true);
    });
  });

  test("a file that is not a database is unreadable and is left untouched", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      await writeFile(path, "not an sqlite database");
      expect((await failureScoped(openSqlite(path))).reason).toBe("Unreadable");
      expect((await failure(sqliteMigrationStatus(path, folder))).reason).toBe("Unreadable");
      expect(await readFile(path, "utf8")).toBe("not an sqlite database");
    });
  });

  test("an ordinary open enables foreign keys and rejects orphaned references", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items, notes]);
      await migrate(path, folder);
      const result = await runScoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(path);
          const pragma = yield* db.all<{ foreign_keys: number }>(sql`PRAGMA foreign_keys`);
          const orphan = yield* Effect.exit(db.run(sql`INSERT INTO notes (item_id) VALUES (999)`));
          return { foreign_keys: pragma[0]?.foreign_keys, rejected: Exit.isFailure(orphan) };
        }),
      );
      expect(result).toEqual({ foreign_keys: 1, rejected: true });
      expect(inspect<{ n: number }>(path, "SELECT count(*) AS n FROM notes")[0]?.n).toBe(0);
    });
  });

  test("an ordinary open applies WAL durability and memory PRAGMAs", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      await migrate(path, folder);
      const pragmas = await runScoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(path);
          const [journal] = yield* db.all<{ journal_mode: string }>(sql`PRAGMA journal_mode`);
          const [synchronous] = yield* db.all<{ synchronous: number }>(sql`PRAGMA synchronous`);
          const [cacheSize] = yield* db.all<{ cache_size: number }>(sql`PRAGMA cache_size`);
          const [tempStore] = yield* db.all<{ temp_store: number }>(sql`PRAGMA temp_store`);
          return {
            journalMode: journal?.journal_mode,
            synchronous: synchronous?.synchronous,
            cacheSize: cacheSize?.cache_size,
            tempStore: tempStore?.temp_store,
          };
        }),
      );
      expect(pragmas).toEqual({
        journalMode: "wal",
        synchronous: 1,
        cacheSize: -65536,
        tempStore: 2,
      });
    });
  });

  test("a rolled back transaction keeps its rows out and runs no commit callback", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      await migrate(path, folder);
      const callbacks: string[] = [];
      const error = await failureScoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(path);
          yield* db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.run(sql`INSERT INTO items (label) VALUES ('rolled back')`);
              yield* db.$client.afterCommit(
                Effect.sync(() => {
                  callbacks.push("committed");
                }),
              );
              return yield* Effect.fail("rolled back");
            }),
          );
        }),
      );
      expect(error).toBe("rolled back");
      expect(callbacks).toEqual([]);
      expect(labels(path)).toEqual([]);
    });
  });

  test("a committed transaction keeps its rows and runs its commit callback once after the commit", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      await migrate(path, folder);
      const seen: string[][] = [];
      await runScoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(path);
          yield* db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx.run(sql`INSERT INTO items (label) VALUES ('committed')`);
              yield* db.$client.afterCommit(
                Effect.gen(function* () {
                  const rows = yield* db.all<{ label: string }>(
                    sql`SELECT label FROM items ORDER BY id`,
                  );
                  seen.push(rows.map((row) => row.label));
                }).pipe(Effect.orDie),
              );
            }),
          );
        }),
      );
      expect(seen).toEqual([["committed"]]);
      expect(labels(path)).toEqual(["committed"]);
    });
  });

  test("an interrupted transaction rolls back its rows and releases the write lock", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      await migrate(path, folder);
      const started = Promise.withResolvers<void>();
      const fiber = Effect.runFork(
        Effect.scoped(
          Effect.gen(function* () {
            const db = yield* openSqlite(path);
            yield* db.transaction((tx) =>
              Effect.gen(function* () {
                yield* tx.run(sql`INSERT INTO items (label) VALUES ('interrupted')`);
                yield* Effect.sync(() => started.resolve());
                yield* Effect.never;
              }),
            );
          }),
        ),
      );
      await started.promise;
      await Effect.runPromise(Fiber.interrupt(fiber));
      await insertLabel(path, "after");
      expect(labels(path)).toEqual(["after"]);
    });
  }, 20000);

  test("migrating an absent file provisions it private, and an existing file keeps its mode and inode", async () => {
    await withDirectory(async (dir) => {
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);

      const created = join(dir, "created.db");
      await migrate(created, folder);
      expect((await stat(created)).mode & 0o777).toBe(0o600);

      const sidecarModes = await runScoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(created);
          yield* db.run(sql`INSERT INTO items (label) VALUES ('open')`);
          return yield* Effect.promise(() =>
            Promise.all(
              [`${created}-wal`, `${created}-shm`].map(
                async (file) => (await stat(file)).mode & 0o777,
              ),
            ),
          );
        }),
      );
      expect(sidecarModes).toEqual([0o600, 0o600]);

      const existing = join(dir, "existing.db");
      const seed = new Database(existing, { create: true });
      seed.run("CREATE TABLE preexisting (id INTEGER)");
      seed.run("INSERT INTO preexisting VALUES (7)");
      seed.close();
      await chmod(existing, 0o644);
      const before = await stat(existing);
      await migrate(existing, folder);
      const after = await stat(existing);
      expect(after.mode & 0o777).toBe(0o644);
      expect(after.ino).toBe(before.ino);
      expect(inspect(existing, "SELECT id FROM preexisting")).toEqual([{ id: 7 }]);
      expect(ledger(existing)).toEqual([items[0]]);
    });
  });

  test("a directory at the database path is refused as not a regular file before SQLite opens it", async () => {
    await withDirectory(async (dir) => {
      const path = join(dir, "subspace.db");
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      await mkdir(path);
      expect((await failureScoped(openSqlite(path))).reason).toBe("NotRegular");
      expect((await failure(migrateSqlite(path, folder))).reason).toBe("NotRegular");
      expect((await failure(sqliteMigrationStatus(path, folder))).reason).toBe("NotRegular");
      expect((await stat(path)).isDirectory()).toBe(true);
      expect(await readdir(path)).toEqual([]);
    });
  });

  test("every entry point requires an absolute database path", async () => {
    await withDirectory(async (dir) => {
      const folder = join(dir, "migrations");
      await writeMigrations(folder, [items]);
      const relative = `relative-${crypto.randomUUID()}.db`;
      const reasons = [
        (await failureScoped(openSqlite(relative))).reason,
        (await failure(migrateSqlite(relative, folder))).reason,
        (await failure(sqliteMigrationStatus(relative, folder))).reason,
      ];
      expect(reasons).toEqual(["NotAbsolute", "NotAbsolute", "NotAbsolute"]);
      expect(existsSync(join(process.cwd(), relative))).toBe(false);
    });
  });
});
