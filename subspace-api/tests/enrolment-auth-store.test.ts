import { describe, expect, test } from "bun:test";
import { Effect, Result, type Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { checkEnrolmentToken, mintEnrolmentToken } from "../src/enrolment";
import * as postgres from "../src/schema";
import type { EnrolmentAuthStore } from "../src/stores/enrolment-auth/contract";
import { enrolmentAuthStorePostgres } from "../src/stores/enrolment-auth/postgres";
import { enrolmentAuthStoreSqlite } from "../src/stores/enrolment-auth/sqlite";
import type { NewTokenRow, TokenRow } from "../src/stores/enrolment-tokens/contract";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

const future = () => new Date(Date.now() + 3600_000);
const past = () => new Date(Date.now() - 60_000);

/** A fictional organisation with one administrator and one fleet, all synthetic. */
function fixture() {
  const org = crypto.randomUUID();
  const fleet = crypto.randomUUID();
  const admin = crypto.randomUUID();
  return {
    ids: { org, fleet, admin },
    organisations: [{ id: org, provider: "dev" as const, externalId: org }],
    users: [
      {
        id: admin,
        organisationId: org,
        subject: "example-admin",
        displayName: "Example Admin",
        role: "admin" as const,
      },
    ],
    fleets: [{ id: fleet, organisationId: org, slug: "alpha", name: "Alpha fleet", version: 1 }],
  };
}

type Ids = ReturnType<typeof fixture>["ids"];

/** A grant to seed and the token that names it, whose hash is the row's. */
function issue(ids: Ids, overrides: Partial<NewTokenRow> = {}) {
  const id = crypto.randomUUID();
  const { token, hash } = mintEnrolmentToken(id);
  const row: NewTokenRow = {
    id,
    organisationId: ids.org,
    fleetId: ids.fleet,
    tokenHash: hash,
    expiresAt: future(),
    maxUses: 2,
    uses: 0,
    createdById: ids.admin,
    createdAt: new Date(),
    revokedAt: null,
    revokedById: null,
    ...overrides,
  };
  return { id, token, row };
}

interface Backend {
  readonly store: EnrolmentAuthStore;
  readonly ids: Ids;
  readonly seed: (row: NewTokenRow) => Effect.Effect<void, unknown>;
  readonly rows: () => Effect.Effect<readonly TokenRow[], unknown>;
  readonly auditCount: () => Effect.Effect<number, unknown>;
}

function sqliteBackend(db: SqliteDatabase): Effect.Effect<Backend, unknown> {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.users).values(data.users);
    yield* db.insert(sqlite.fleets).values(data.fleets);
    return {
      store: enrolmentAuthStoreSqlite(db),
      ids: data.ids,
      seed: (row) => db.insert(sqlite.enrolmentTokens).values(row).pipe(Effect.asVoid),
      rows: () => db.select().from(sqlite.enrolmentTokens),
      auditCount: () => Effect.map(db.select().from(sqlite.auditLogs), (rows) => rows.length),
    } satisfies Backend;
  });
}

function postgresBackend(db: PgDb): Effect.Effect<Backend, unknown> {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(postgres.organisations).values(data.organisations);
    yield* db.insert(postgres.users).values(data.users);
    yield* db.insert(postgres.fleets).values(data.fleets);
    return {
      store: enrolmentAuthStorePostgres(db),
      ids: data.ids,
      seed: (row) => db.insert(postgres.enrolmentTokens).values(row).pipe(Effect.asVoid),
      rows: () => db.select().from(postgres.enrolmentTokens),
      auditCount: () => Effect.map(db.select().from(postgres.auditLogs), (rows) => rows.length),
    } satisfies Backend;
  });
}

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>): Promise<A> {
  const fixture = await isolatedDatabase("enrolment-auth");
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(Database, (db) => use(db)).pipe(Effect.provide(databaseLayer(fixture.url))),
      ),
    );
  } finally {
    await fixture.drop();
  }
}

/** The refusal a check gives, failing the test if the token was accepted. */
const refusalOf = (store: EnrolmentAuthStore, token: string) =>
  Effect.gen(function* () {
    const result = yield* Effect.result(checkEnrolmentToken(store, token));
    if (Result.isSuccess(result)) throw new Error("The enrolment token was accepted.");
    return result.failure;
  });

type Run = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

function cases(run: Run) {
  /** Runs a check and asserts that it wrote neither a grant row nor an audit entry. */
  const unchanged = (backend: Backend, check: () => Effect.Effect<void, unknown>) =>
    Effect.gen(function* () {
      const before = yield* backend.rows();
      const audits = yield* backend.auditCount();
      yield* check();
      expect(yield* backend.rows()).toEqual(before);
      expect(yield* backend.auditCount()).toBe(audits);
    });

  test("a valid grant authenticates with its fleet and organisation, and writes nothing", () =>
    run((backend) =>
      Effect.gen(function* () {
        const grant = issue(backend.ids);
        yield* backend.seed(grant.row);
        yield* unchanged(backend, () =>
          Effect.gen(function* () {
            expect(yield* checkEnrolmentToken(backend.store, grant.token)).toEqual({
              tokenId: grant.id,
              organisationId: backend.ids.org,
              fleetId: backend.ids.fleet,
            });
          }),
        );
      }),
    ));

  test("an exhausted grant still authenticates, because uses are not checked here", () =>
    run((backend) =>
      Effect.gen(function* () {
        const grant = issue(backend.ids, { maxUses: 1, uses: 1 });
        yield* backend.seed(grant.row);
        yield* unchanged(backend, () =>
          Effect.gen(function* () {
            expect((yield* checkEnrolmentToken(backend.store, grant.token)).tokenId).toBe(grant.id);
          }),
        );
      }),
    ));

  test("a revoked grant is refused, and revocation is reported before expiry", () =>
    run((backend) =>
      Effect.gen(function* () {
        const revoked = issue(backend.ids, {
          revokedAt: new Date(),
          revokedById: backend.ids.admin,
        });
        const revokedAndExpired = issue(backend.ids, {
          expiresAt: past(),
          revokedAt: new Date(),
          revokedById: backend.ids.admin,
        });
        yield* backend.seed(revoked.row);
        yield* backend.seed(revokedAndExpired.row);
        yield* unchanged(backend, () =>
          Effect.gen(function* () {
            for (const grant of [revoked, revokedAndExpired]) {
              const failure = yield* refusalOf(backend.store, grant.token);
              expect(failure).toMatchObject({
                status: 401,
                detail: "This enrolment token was revoked.",
              });
            }
          }),
        );
      }),
    ));

  test("an expired grant is refused", () =>
    run((backend) =>
      Effect.gen(function* () {
        const grant = issue(backend.ids, { expiresAt: past() });
        yield* backend.seed(grant.row);
        yield* unchanged(backend, () =>
          Effect.gen(function* () {
            expect(yield* refusalOf(backend.store, grant.token)).toMatchObject({
              status: 401,
              detail: "This enrolment token has expired.",
            });
          }),
        );
      }),
    ));

  test("an unknown grant is refused as invalid", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { token } = mintEnrolmentToken(crypto.randomUUID());
        yield* unchanged(backend, () =>
          Effect.gen(function* () {
            expect(yield* refusalOf(backend.store, token)).toMatchObject({
              status: 401,
              detail: "A valid enrolment token is required.",
            });
          }),
        );
      }),
    ));

  test("a mismatched secret for a real grant is refused as invalid, without echoing the token", () =>
    run((backend) =>
      Effect.gen(function* () {
        const grant = issue(backend.ids);
        yield* backend.seed(grant.row);
        const { token: wrong } = mintEnrolmentToken(grant.id);
        yield* unchanged(backend, () =>
          Effect.gen(function* () {
            const failure = yield* refusalOf(backend.store, wrong);
            expect(failure).toMatchObject({
              status: 401,
              detail: "A valid enrolment token is required.",
            });
            expect(JSON.stringify(failure)).not.toContain(wrong);
          }),
        );
      }),
    ));

  test("text that is not an enrolment token is refused as invalid before any read", () =>
    run((backend) =>
      Effect.gen(function* () {
        yield* unchanged(backend, () =>
          Effect.gen(function* () {
            expect(yield* refusalOf(backend.store, "senr1.not-a-token")).toMatchObject({
              status: 401,
              detail: "A valid enrolment token is required.",
            });
          }),
        );
      }),
    ));
}

describe("SQLite enrolment auth store", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));
});

describe.skipIf(!testDatabase)("PostgreSQL enrolment auth store", () => {
  cases((use) => withPostgres((db) => Effect.flatMap(postgresBackend(db), use)));
});
