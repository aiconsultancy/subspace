import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { Effect, type Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import * as sqlite from "../src/db/sqlite-schema";
import {
  type EnrolmentGrantInput,
  insertEnrolmentToken,
  issueTokenWith,
  listTokensWith,
  readEnrolmentToken,
  revokeTokenWith,
} from "../src/enrolment";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type { EnrolmentTokenStore } from "../src/stores/enrolment-tokens/contract";
import { enrolmentTokenStorePostgres } from "../src/stores/enrolment-tokens/postgres";
import {
  enrolmentTokenStoreSqlite,
  insertEnrolmentTokenSqlite,
} from "../src/stores/enrolment-tokens/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

const id = () => crypto.randomUUID();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const base = Date.parse("2026-11-20T09:00:00.000Z");
const at = (minutes: number) => new Date(base + minutes * 60_000);
const hourFromNow = () => new Date(Date.now() + 3600_000);
const issuedLabels = [
  "createdAt",
  "createdByUserId",
  "expiresAt",
  "fleetId",
  "id",
  "maxUses",
  "revokedAt",
  "revokedByUserId",
  "uses",
];

/** A fictional organisation with an admin, a member, a captain and two fleets, and a second organisation. */
function scenario() {
  const ids = {
    org: id(),
    foreign: id(),
    admin: id(),
    person: id(),
    agent: id(),
    foreignAdmin: id(),
    alpha: id(),
    bravo: id(),
    foreignAlpha: id(),
  };
  const organisations = [
    { id: ids.org, provider: "dev" as const, externalId: ids.org },
    { id: ids.foreign, provider: "dev" as const, externalId: ids.foreign },
  ];
  const users = [
    {
      id: ids.admin,
      organisationId: ids.org,
      subject: "example-admin",
      displayName: "Example Admin",
      role: "admin" as const,
    },
    {
      id: ids.person,
      organisationId: ids.org,
      subject: "example-person",
      displayName: "Example Person",
    },
    {
      id: ids.agent,
      organisationId: ids.org,
      subject: "example-captain",
      ...agentNameValues({ name: "Example Captain" }),
      agentRank: "captain" as const,
      agentFleet: "alpha",
      agentModel: "example-model",
      agentIrcNick: "ExampleCaptain",
      username: "ExampleCaptain",
      registeredById: ids.admin,
    },
    {
      id: ids.foreignAdmin,
      organisationId: ids.foreign,
      subject: "example-foreign-admin",
      displayName: "Foreign Admin",
      role: "admin" as const,
    },
  ];
  const fleets = [
    { id: ids.alpha, organisationId: ids.org, slug: "alpha", name: "Alpha fleet", version: 1 },
    { id: ids.bravo, organisationId: ids.org, slug: "bravo", name: "Bravo fleet", version: 1 },
    {
      id: ids.foreignAlpha,
      organisationId: ids.foreign,
      slug: "alpha",
      name: "Foreign alpha",
      version: 1,
    },
  ];
  return { ids, organisations, users, fleets };
}

type Ids = ReturnType<typeof scenario>["ids"];

interface TokenRecord {
  readonly id: string;
  readonly organisationId: string;
  readonly fleetId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly maxUses: number;
  readonly uses: number;
  readonly createdById: string;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
  readonly revokedById: string | null;
}

interface AuditState {
  readonly action: string;
  readonly organisationId: string;
  readonly entityId: string | null;
  readonly actorId: string | null;
  readonly changes: Record<string, unknown>;
}

interface Grant {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: string;
  readonly maxUses: number;
}

interface Backend {
  readonly store: EnrolmentTokenStore;
  readonly ids: Ids;
  readonly member: (memberId: string) => Member;
  readonly rows: () => Effect.Effect<readonly TokenRecord[], unknown>;
  readonly audits: () => Effect.Effect<readonly AuditState[], unknown>;
  readonly seed: (row: TokenRecord) => Effect.Effect<void, unknown>;
  readonly provision: (
    input: EnrolmentGrantInput,
    rollback: boolean,
  ) => Effect.Effect<Grant, unknown>;
  readonly failAudit: (action: string) => Effect.Effect<void, unknown>;
  readonly restoreAudit: (action: string) => Effect.Effect<void, unknown>;
  readonly foreignKeyViolations?: () => Effect.Effect<number, unknown>;
}

const tokenRecord = (row: {
  id: string;
  organisationId: string;
  fleetId: string;
  tokenHash: string;
  expiresAt: Date;
  maxUses: number;
  uses: number;
  createdById: string;
  createdAt: Date;
  revokedAt: Date | null;
  revokedById: string | null;
}): TokenRecord => ({
  id: row.id,
  organisationId: row.organisationId,
  fleetId: row.fleetId,
  tokenHash: row.tokenHash,
  expiresAt: row.expiresAt,
  maxUses: row.maxUses,
  uses: row.uses,
  createdById: row.createdById,
  createdAt: row.createdAt,
  revokedAt: row.revokedAt,
  revokedById: row.revokedById,
});

const auditState = (row: AuditState): AuditState => ({
  action: row.action,
  organisationId: row.organisationId,
  entityId: row.entityId,
  actorId: row.actorId,
  changes: row.changes,
});

function seedToken(
  ids: Ids,
  overrides: Partial<TokenRecord> & Pick<TokenRecord, "id" | "fleetId">,
): TokenRecord {
  return {
    organisationId: ids.org,
    tokenHash: digest(overrides.id),
    expiresAt: hourFromNow(),
    maxUses: 16,
    uses: 0,
    createdById: ids.admin,
    createdAt: at(0),
    revokedAt: null,
    revokedById: null,
    ...overrides,
  };
}

function sqliteBackend(db: SqliteDatabase): Effect.Effect<Backend, unknown> {
  return Effect.gen(function* () {
    const data = scenario();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const members = yield* db.insert(sqlite.users).values(data.users).returning();
    yield* db.insert(sqlite.fleets).values(data.fleets);
    return {
      store: enrolmentTokenStoreSqlite(db),
      ids: data.ids,
      member: (memberId) => members.find((member) => member.id === memberId)!,
      rows: () =>
        Effect.map(db.select().from(sqlite.enrolmentTokens), (rows) => rows.map(tokenRecord)),
      audits: () => Effect.map(db.select().from(sqlite.auditLogs), (rows) => rows.map(auditState)),
      seed: (row) => db.insert(sqlite.enrolmentTokens).values(row).pipe(Effect.asVoid),
      provision: (input, rollback) =>
        db.transaction((tx) =>
          Effect.flatMap(insertEnrolmentTokenSqlite(tx, input), (grant) =>
            rollback ? Effect.fail(new Error("provisioning rolled back")) : Effect.succeed(grant),
          ),
        ),
      failAudit: (action) =>
        db.$client
          .unsafe(
            `CREATE TRIGGER fail_audit_${action} BEFORE INSERT ON audit_logs WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
          )
          .pipe(Effect.asVoid),
      restoreAudit: (action) =>
        db.$client.unsafe(`DROP TRIGGER fail_audit_${action}`).pipe(Effect.asVoid),
      foreignKeyViolations: () =>
        Effect.map(db.$client.unsafe("PRAGMA foreign_key_check"), (rows) => rows.length),
    } satisfies Backend;
  });
}

function postgresBackend(
  db: PgDb,
  client: { query: (text: string) => Promise<unknown> },
): Effect.Effect<Backend, unknown> {
  return Effect.gen(function* () {
    const data = scenario();
    yield* db.insert(postgres.organisations).values(data.organisations);
    const members = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.fleets).values(data.fleets);
    return {
      store: enrolmentTokenStorePostgres(db),
      ids: data.ids,
      member: (memberId) => members.find((member) => member.id === memberId)!,
      rows: () =>
        Effect.map(db.select().from(postgres.enrolmentTokens), (rows) => rows.map(tokenRecord)),
      audits: () =>
        Effect.map(db.select().from(postgres.auditLogs), (rows) => rows.map(auditState)),
      seed: (row) => db.insert(postgres.enrolmentTokens).values(row).pipe(Effect.asVoid),
      provision: (input, rollback) =>
        db.transaction((tx) =>
          Effect.flatMap(insertEnrolmentToken(tx, input), (grant) =>
            rollback ? Effect.fail(new Error("provisioning rolled back")) : Effect.succeed(grant),
          ),
        ),
      failAudit: (action) =>
        Effect.promise(() =>
          client.query(`
            CREATE OR REPLACE FUNCTION fail_audit_${action}() RETURNS trigger LANGUAGE plpgsql AS
              $$ BEGIN RAISE EXCEPTION 'forced failure'; END $$;
            CREATE TRIGGER fail_audit_${action} BEFORE INSERT ON audit_logs
              FOR EACH ROW WHEN (NEW.action = '${action}')
              EXECUTE FUNCTION fail_audit_${action}();
          `),
        ).pipe(Effect.asVoid),
      restoreAudit: (action) =>
        Effect.promise(() =>
          client.query(`
            DROP TRIGGER fail_audit_${action} ON audit_logs;
            DROP FUNCTION fail_audit_${action}();
          `),
        ).pipe(Effect.asVoid),
    } satisfies Backend;
  });
}

async function withPostgres<A, E>(
  use: (
    db: PgDb,
    client: { query: (text: string) => Promise<unknown> },
  ) => Effect.Effect<A, E, Scope.Scope>,
) {
  const fixture = await isolatedDatabase("enrolment-tokens");
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.flatMap(Database, (db) => use(db, fixture.client)).pipe(
          Effect.provide(databaseLayer(fixture.url)),
        ),
      ),
    );
  } finally {
    await fixture.drop();
  }
}

const refusal = (error: unknown, status: number, detail: string) =>
  expect(error).toMatchObject({ status, detail });

const forAudit = (audits: readonly AuditState[], action: string) =>
  audits.filter((audit) => audit.action === action);

type Run = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

function cases(run: Run) {
  test("issues a token that is shown once, stored as a hash and listed without its secret", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const admin = member(ids.admin);
        const grant = yield* issueTokenWith(store, admin, "alpha", {});
        expect(grant.token).toMatch(/^senr1\.[A-Za-z0-9_-]{64}$/u);
        expect(grant.maxUses).toBe(16);
        const lifetime = Date.parse(grant.expiresAt) - Date.now();
        expect(lifetime).toBeGreaterThan(3500_000);
        expect(lifetime).toBeLessThanOrEqual(3600_000);

        const [row] = yield* backend.rows();
        expect(row).toMatchObject({ id: grant.id, fleetId: ids.alpha, uses: 0, revokedAt: null });
        expect(readEnrolmentToken(grant.token)?.hash.toString("hex")).toBe(row!.tokenHash);
        expect(row!.tokenHash).not.toContain(grant.token);

        const listed = yield* listTokensWith(store, admin, "alpha");
        expect(listed.items).toHaveLength(1);
        expect(Object.keys(listed.items[0]!).sort()).toEqual(issuedLabels);
        const serialised = JSON.stringify(listed);
        expect(serialised).not.toContain(grant.token);
        expect(serialised).not.toContain(row!.tokenHash);
        if (backend.foreignKeyViolations) expect(yield* backend.foreignKeyViolations()).toBe(0);
      }),
    ));

  test("takes the lifetime and uses requested, and a fleet by ID in either case", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const admin = member(ids.admin);
        const grant = yield* issueTokenWith(store, admin, ids.alpha.toUpperCase(), {
          expiresInSeconds: 120,
          maxUses: 3,
        });
        expect(grant.maxUses).toBe(3);
        const lifetime = Date.parse(grant.expiresAt) - Date.now();
        expect(lifetime).toBeGreaterThan(100_000);
        expect(lifetime).toBeLessThanOrEqual(120_000);
        const listed = yield* listTokensWith(store, admin, ids.alpha.toUpperCase());
        expect(listed.items.map((item) => item.id)).toEqual([grant.id]);
        expect(listed.items[0]).toMatchObject({ maxUses: 3, uses: 0, fleetId: ids.alpha });
      }),
    ));

  test("scopes tokens to their fleet and organisation, refusing other organisations' fleets", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const bravoToken = seedToken(ids, { id: id(), fleetId: ids.bravo });
        yield* backend.seed(bravoToken);
        const admin = member(ids.admin);
        const alpha = yield* listTokensWith(store, admin, "alpha");
        expect(alpha.items).toEqual([]);
        const bravo = yield* listTokensWith(store, admin, "bravo");
        expect(bravo.items.map((item) => item.id)).toEqual([bravoToken.id]);

        const foreignAdmin = member(ids.foreignAdmin);
        refusal(
          yield* Effect.flip(listTokensWith(store, foreignAdmin, "bravo")),
          404,
          "Fleet not found.",
        );
        refusal(
          yield* Effect.flip(issueTokenWith(store, foreignAdmin, "bravo", {})),
          404,
          "Fleet not found.",
        );
        const own = yield* issueTokenWith(store, foreignAdmin, "alpha", {});
        const rows = yield* backend.rows();
        expect(rows.find((row) => row.id === own.id)).toMatchObject({
          organisationId: ids.foreign,
          fleetId: ids.foreignAlpha,
        });
        refusal(
          yield* Effect.flip(revokeTokenWith(store, admin, "alpha", own.id)),
          404,
          "Enrolment token not found.",
        );
      }),
    ));

  test("refuses members and agents before any lookup or write", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const denied = "Enrolment tokens are managed by an organisation administrator.";
        for (const caller of [member(ids.person), member(ids.agent)]) {
          refusal(yield* Effect.flip(listTokensWith(store, caller, "alpha")), 403, denied);
          refusal(yield* Effect.flip(issueTokenWith(store, caller, "alpha", {})), 403, denied);
          refusal(
            yield* Effect.flip(revokeTokenWith(store, caller, "alpha", ids.alpha)),
            403,
            denied,
          );
        }
        expect(yield* backend.rows()).toEqual([]);
        expect(yield* backend.audits()).toEqual([]);
      }),
    ));

  test("lists each token's expiry, uses and revocation as stored, newest first", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const expiredAt = new Date(Date.now() - 3600_000);
        const revokedAt = at(-2.5);
        yield* backend.seed(
          seedToken(ids, {
            id: "00000000-0000-4000-8000-0000000000a1",
            fleetId: ids.alpha,
            expiresAt: expiredAt,
            maxUses: 5,
            uses: 2,
            createdAt: at(-3),
          }),
        );
        yield* backend.seed(
          seedToken(ids, {
            id: "00000000-0000-4000-8000-0000000000a2",
            fleetId: ids.alpha,
            createdAt: at(-2),
            revokedAt,
            revokedById: ids.admin,
          }),
        );
        yield* backend.seed(
          seedToken(ids, {
            id: "00000000-0000-4000-8000-0000000000a3",
            fleetId: ids.alpha,
            createdAt: at(-1),
            expiresAt: at(600),
            maxUses: 1,
          }),
        );
        const listed = yield* listTokensWith(store, member(ids.admin), "alpha");
        expect(listed.items.map((item) => item.id)).toEqual([
          "00000000-0000-4000-8000-0000000000a3",
          "00000000-0000-4000-8000-0000000000a2",
          "00000000-0000-4000-8000-0000000000a1",
        ]);
        expect(listed.items[2]).toMatchObject({
          expiresAt: expiredAt.toISOString(),
          maxUses: 5,
          uses: 2,
          revokedAt: null,
          revokedByUserId: null,
        });
        expect(listed.items[1]).toMatchObject({
          revokedAt: revokedAt.toISOString(),
          revokedByUserId: ids.admin,
        });
        expect(listed.items[0]).toMatchObject({
          expiresAt: at(600).toISOString(),
          maxUses: 1,
        });
      }),
    ));

  test("revokes once and keeps the record: a repeat leaves the token and its audit unchanged", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const admin = member(ids.admin);
        const grant = yield* issueTokenWith(store, admin, "alpha", {});
        const first = yield* revokeTokenWith(store, admin, "alpha", grant.id);
        expect(first).toMatchObject({ id: grant.id, revokedByUserId: ids.admin });
        expect(first.revokedAt).toEqual(expect.any(String));
        const audits = yield* backend.audits();
        const before = yield* backend.rows();

        const again = yield* revokeTokenWith(store, admin, "alpha", grant.id);
        expect(again).toEqual(first);
        expect(yield* backend.rows()).toEqual(before);
        expect(yield* backend.audits()).toHaveLength(audits.length);
        expect(forAudit(yield* backend.audits(), "enrolmentTokenRevoked")).toHaveLength(1);
      }),
    ));

  test("revokes by ID in either case, and refuses an unknown token and another fleet's", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const admin = member(ids.admin);
        const bravoToken = seedToken(ids, { id: id(), fleetId: ids.bravo });
        yield* backend.seed(bravoToken);
        refusal(
          yield* Effect.flip(revokeTokenWith(store, admin, "alpha", bravoToken.id)),
          404,
          "Enrolment token not found.",
        );
        refusal(
          yield* Effect.flip(revokeTokenWith(store, admin, "alpha", id())),
          404,
          "Enrolment token not found.",
        );
        const result = yield* revokeTokenWith(store, admin, "bravo", bravoToken.id.toUpperCase());
        expect(result.id).toBe(bravoToken.id);
        expect((yield* backend.rows()).find((row) => row.id === bravoToken.id)?.revokedById).toBe(
          ids.admin,
        );
      }),
    ));

  test("audits an issue and a revocation with the token's fleet and figures", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const admin = member(ids.admin);
        const grant = yield* issueTokenWith(store, admin, "alpha", { maxUses: 4 });
        yield* revokeTokenWith(store, admin, "alpha", grant.id);
        const audits = yield* backend.audits();
        expect(forAudit(audits, "enrolmentTokenCreated")).toEqual([
          {
            action: "enrolmentTokenCreated",
            organisationId: ids.org,
            entityId: grant.id,
            actorId: ids.admin,
            changes: { fleetId: ids.alpha, expiresAt: grant.expiresAt, maxUses: 4 },
          },
        ]);
        expect(forAudit(audits, "enrolmentTokenRevoked")).toEqual([
          {
            action: "enrolmentTokenRevoked",
            organisationId: ids.org,
            entityId: grant.id,
            actorId: ids.admin,
            changes: { fleetId: ids.alpha, uses: 0 },
          },
        ]);
      }),
    ));

  test("rolls back a failed issue with its audit, then a retry succeeds", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const admin = member(ids.admin);
        yield* backend.failAudit("enrolmentTokenCreated");
        const failure = yield* Effect.flip(issueTokenWith(store, admin, "alpha", {}));
        expect(failure).not.toHaveProperty("status");
        yield* backend.restoreAudit("enrolmentTokenCreated");
        expect(yield* backend.rows()).toEqual([]);
        expect(yield* backend.audits()).toEqual([]);
        yield* issueTokenWith(store, admin, "alpha", {});
        expect(yield* backend.rows()).toHaveLength(1);
      }),
    ));

  test("rolls back a failed revocation, so the token stays active", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member, store } = backend;
        const admin = member(ids.admin);
        const grant = yield* issueTokenWith(store, admin, "alpha", {});
        yield* backend.failAudit("enrolmentTokenRevoked");
        const failure = yield* Effect.flip(revokeTokenWith(store, admin, "alpha", grant.id));
        expect(failure).not.toHaveProperty("status");
        yield* backend.restoreAudit("enrolmentTokenRevoked");
        expect((yield* backend.rows())[0]).toMatchObject({ id: grant.id, revokedAt: null });
        expect(forAudit(yield* backend.audits(), "enrolmentTokenRevoked")).toEqual([]);
        yield* revokeTokenWith(store, admin, "alpha", grant.id);
        expect((yield* backend.rows())[0]?.revokedAt).toEqual(expect.any(Date));
      }),
    ));

  test("a provisioning grant is written in the caller's transaction and rolls back with it", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids } = backend;
        const input = {
          organisationId: ids.org,
          fleetId: ids.alpha,
          createdById: ids.admin,
          lifetime: 3600,
          maxUses: 12,
        };
        const failure = yield* Effect.flip(backend.provision(input, true));
        expect(String(failure)).toContain("provisioning rolled back");
        expect(yield* backend.rows()).toEqual([]);

        const grant = yield* backend.provision(input, false);
        expect(grant.token).toMatch(/^senr1\./u);
        expect(grant.maxUses).toBe(12);
        const [row] = yield* backend.rows();
        expect(row).toMatchObject({ id: grant.id, fleetId: ids.alpha, maxUses: 12, uses: 0 });
        expect(readEnrolmentToken(grant.token)?.hash.toString("hex")).toBe(row!.tokenHash);
      }),
    ));
}

describe("SQLite enrolment token store", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));
});

describe.skipIf(!testDatabase)("PostgreSQL enrolment token store", () => {
  cases((use) => withPostgres((db, client) => Effect.flatMap(postgresBackend(db, client), use)));
});
