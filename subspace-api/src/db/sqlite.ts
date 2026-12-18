import { open, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { make as makeClient, SqliteClient } from "@effect/sql-sqlite-bun/SqliteClient";
import { type EffectSQLiteBunDatabase, makeWithDefaults } from "drizzle-orm/effect-sqlite-bun";
import { Data, Effect, type Scope } from "effect";
import * as Reactivity from "effect/reactivity/Reactivity";
import { SqlClient } from "effect/sql";
import { SqlError } from "effect/sql/SqlError";

type SqliteErrorReason =
  | "NotAbsolute"
  | "Missing"
  | "NotRegular"
  | "Unreadable"
  | "Locked"
  | "ForeignKeysOff"
  | "MigrationsUnreadable"
  | "MigrationsPending"
  | "MigrationsUnknown"
  | "MigrationFailed";

export class SqliteError extends Data.TaggedError("SqliteError")<{
  readonly reason: SqliteErrorReason;
}> {}

export type SqliteDatabase = EffectSQLiteBunDatabase & { readonly $client: SqliteClient };

/** Run a read-only transaction with deferred BEGIN so it does not take the write lock. */
export const sqliteReadSnapshot = <A, E, R>(transaction: Effect.Effect<A, E, R>) =>
  Effect.provideService(transaction, SqlClient.BeginTransaction, "BEGIN");

declare const absolutePath: unique symbol;
type AbsolutePath = string & { readonly [absolutePath]: true };

export function parseAbsolutePath(path: string): Effect.Effect<AbsolutePath, SqliteError> {
  return isAbsolute(path)
    ? Effect.succeed(path as AbsolutePath)
    : Effect.fail(new SqliteError({ reason: "NotAbsolute" }));
}

export function connectionFailure(cause: unknown) {
  return new SqliteError({
    reason:
      cause instanceof SqlError && cause.reason._tag === "LockTimeoutError"
        ? "Locked"
        : "Unreadable",
  });
}

function systemErrorCode(cause: unknown) {
  return cause instanceof Error && "code" in cause && typeof cause.code === "string"
    ? cause.code
    : undefined;
}

function requireRegularFile(path: AbsolutePath): Effect.Effect<void, SqliteError> {
  return Effect.tryPromise({
    try: () => stat(path),
    catch: (cause) =>
      new SqliteError({
        reason:
          systemErrorCode(cause) === "ENOENT" || systemErrorCode(cause) === "ENOTDIR"
            ? "Missing"
            : "Unreadable",
      }),
  }).pipe(
    Effect.flatMap((info) =>
      info.isFile() ? Effect.void : Effect.fail(new SqliteError({ reason: "NotRegular" })),
    ),
  );
}

// Exclusive creation at 0600 never widens the mode, and an existing file is only checked, never chmoded or replaced.
function provisionFile(path: AbsolutePath): Effect.Effect<void, SqliteError> {
  return Effect.tryPromise({
    try: async () => (await open(path, "wx", 0o600)).close(),
    catch: (cause) => cause,
  }).pipe(
    Effect.catch((cause) =>
      systemErrorCode(cause) === "EEXIST"
        ? Effect.void
        : Effect.fail(new SqliteError({ reason: "Unreadable" })),
    ),
    Effect.andThen(requireRegularFile(path)),
  );
}

function connect(path: AbsolutePath, options: { readonly readonly: boolean }) {
  return makeClient({ filename: path, readonly: options.readonly, create: false }).pipe(
    Effect.provide(Reactivity.layer),
    Effect.mapError(connectionFailure),
  );
}

function openWritable(path: AbsolutePath): Effect.Effect<SqliteDatabase, SqliteError, Scope.Scope> {
  return Effect.gen(function* () {
    // The writable Effect client defaults to BEGIN IMMEDIATE. sqliteReadSnapshot opts out.
    const client = yield* connect(path, { readonly: false });
    yield* client`PRAGMA foreign_keys = ON`.pipe(Effect.mapError(connectionFailure));
    const [pragma] = yield* client<{ readonly foreign_keys: number }>`PRAGMA foreign_keys`.pipe(
      Effect.mapError(connectionFailure),
    );
    if (pragma?.foreign_keys !== 1)
      return yield* Effect.fail(new SqliteError({ reason: "ForeignKeysOff" }));
    // Effect's writable SQLite client enables WAL mode; tune per-connection durability and memory.
    yield* client`PRAGMA synchronous = NORMAL`.pipe(Effect.mapError(connectionFailure));
    yield* client`PRAGMA cache_size = -65536`.pipe(Effect.mapError(connectionFailure));
    yield* client`PRAGMA temp_store = MEMORY`.pipe(Effect.mapError(connectionFailure));
    return yield* makeWithDefaults().pipe(Effect.provideService(SqliteClient, client));
  });
}

export function openSqlite(path: string): Effect.Effect<SqliteDatabase, SqliteError, Scope.Scope> {
  return Effect.gen(function* () {
    const absolute = yield* parseAbsolutePath(path);
    yield* requireRegularFile(absolute);
    return yield* openWritable(absolute);
  });
}

export function openProvisionedSqlite(
  path: AbsolutePath,
): Effect.Effect<SqliteDatabase, SqliteError, Scope.Scope> {
  return Effect.gen(function* () {
    yield* provisionFile(path);
    return yield* openWritable(path);
  });
}

export function openReadonlySqlite(path: AbsolutePath) {
  return Effect.gen(function* () {
    yield* requireRegularFile(path);
    return yield* connect(path, { readonly: true });
  });
}
