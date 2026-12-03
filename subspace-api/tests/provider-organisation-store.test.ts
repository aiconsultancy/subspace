import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Exit, Scope } from "effect";
import { type PrincipalIdentity } from "../src/auth";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import {
  providerOrganisationBindings,
  providerOrganisationClaim,
  type ProviderBinding,
  type ProviderOrganisationClaim,
  releaseProviderOrganisation,
  ReleaseRefused,
} from "../src/provider-organisations";
import * as postgres from "../src/schema";
import {
  providerOrganisationBindingsSqlite,
  providerOrganisationClaimSqlite,
  releaseProviderOrganisationSqlite,
} from "../src/stores/provider-organisations/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One fictional provider organisation set, seeded identically into a migrated SQLite file and a
// fresh migrated PostgreSQL database. The PostgreSQL side calls the wrappers that the callers use.

type Organisation = { provider: "pairing" | "entra" | "workos" | "dev"; externalId: string };
type Linked = { provider: "entra" | "workos"; externalOrganisation: string };
type Account = Linked & { subject: string };
type PgDb = (typeof Database)["Service"];

function newFixture() {
  const id = () => crypto.randomUUID();
  return {
    tenantA: id(),
    tenantOwn: id(),
    workosOwn: id(),
    dev: id(),
    hub: id(),
    otherHub: id(),
    ada: id(),
    fay: id(),
    gil: id(),
    bea: id(),
    cy: id(),
    dee: id(),
    eli: id(),
  };
}
type Fixture = ReturnType<typeof newFixture>;

/**
 * tenant-a is an Entra tenant whose own organisation has a member and a link of its own, and whose
 * other accounts are linked into the hub. tenant-own has members and no binding. workos-b has no
 * members and is bound to the hub by one link. workos-x is linked only into other-hub. dev-c has a
 * member and a provider whose accounts are never linked.
 */
function seedRows(f: Fixture) {
  return {
    organisations: [
      { id: f.tenantA, provider: "entra" as const, externalId: "tenant-a" },
      { id: f.tenantOwn, provider: "entra" as const, externalId: "tenant-own" },
      { id: f.workosOwn, provider: "workos" as const, externalId: "workos-b" },
      { id: f.dev, provider: "dev" as const, externalId: "dev-c" },
      { id: f.hub, provider: "pairing" as const, externalId: "hub" },
      { id: f.otherHub, provider: "pairing" as const, externalId: "other-hub" },
    ],
    people: [
      { id: f.ada, organisationId: f.tenantA, subject: "ada-sub", displayName: "Ada Lead" },
      { id: f.fay, organisationId: f.tenantOwn, subject: "fay-sub", displayName: "Fay Founder" },
      { id: f.gil, organisationId: f.tenantOwn, subject: "gil-sub", displayName: "Gil Guest" },
      { id: f.bea, organisationId: f.hub, subject: "bea-sub", displayName: "Bea Bridge" },
      { id: f.cy, organisationId: f.hub, subject: "cy-sub", displayName: "Cy Crew" },
      { id: f.dee, organisationId: f.otherHub, subject: "dee-sub", displayName: "Dee Deck" },
      { id: f.eli, organisationId: f.dev, subject: "eli-sub", displayName: "Eli Engine" },
    ],
    links: [
      {
        organisationId: f.tenantA,
        userId: f.ada,
        provider: "entra" as const,
        externalOrganisation: "tenant-a",
        subject: "ada-entra",
      },
      {
        organisationId: f.tenantOwn,
        userId: f.fay,
        provider: "entra" as const,
        externalOrganisation: "tenant-own",
        subject: "fay-entra",
      },
      {
        organisationId: f.hub,
        userId: f.bea,
        provider: "entra" as const,
        externalOrganisation: "tenant-a",
        subject: "bea-entra",
      },
      {
        organisationId: f.hub,
        userId: f.cy,
        provider: "entra" as const,
        externalOrganisation: "tenant-a",
        subject: "cy-entra",
      },
      {
        organisationId: f.hub,
        userId: f.cy,
        provider: "workos" as const,
        externalOrganisation: "workos-b",
        subject: "cy-workos",
      },
      {
        organisationId: f.otherHub,
        userId: f.dee,
        provider: "workos" as const,
        externalOrganisation: "workos-x",
        subject: "dee-workos",
      },
    ],
  };
}

function seedSqlite(db: SqliteDatabase, f: Fixture) {
  const seed = seedRows(f);
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(seed.organisations);
    yield* db.insert(sqlite.users).values(seed.people);
    yield* db.insert(sqlite.memberIdentities).values(seed.links);
  });
}

function seedPostgres(db: PgDb, f: Fixture) {
  const seed = seedRows(f);
  return Effect.gen(function* () {
    yield* db.insert(postgres.organisations).values(seed.organisations);
    yield* db.insert(postgres.users).values(seed.people);
    yield* db.insert(postgres.memberIdentities).values(seed.links);
  });
}

type AuditRecord = {
  readonly organisationId: string;
  readonly actorType: string;
  readonly actorDisplayName: string | null;
  readonly source: string;
  readonly entityId: string | null;
  readonly changes: Record<string, unknown>;
};

const auditRecord = (row: AuditRecord): AuditRecord => ({
  organisationId: row.organisationId,
  actorType: row.actorType,
  actorDisplayName: row.actorDisplayName,
  source: row.source,
  entityId: row.entityId,
  changes: row.changes,
});

/** Ends a transaction without committing it, so that its writes are rolled back. */
class Rollback extends Error {}

/** The text of an error and of the causes that its driver wrapped around the database's own. */
const messages = (error: unknown): string =>
  error instanceof Error
    ? [error.message, error.cause ? messages(error.cause) : ""].join(" ")
    : String(error);

type Backend = {
  readonly fixture: Fixture;
  readonly claim: (identity: PrincipalIdentity) => Promise<ProviderOrganisationClaim>;
  /** Claims, links `member` under `organisationId`, claims again, then rolls the link back. */
  readonly claimAroundLink: (
    account: Account,
    member: string,
    organisationId: string,
  ) => Promise<[ProviderOrganisationClaim, ProviderOrganisationClaim]>;
  readonly bindings: () => Promise<ProviderBinding[]>;
  readonly release: (organisation: Organisation, account: Linked) => Promise<string[]>;
  readonly auditRecords: () => Promise<AuditRecord[]>;
  readonly failAuditRecords: () => Promise<void>;
  readonly restoreAuditRecords: () => Promise<void>;
  readonly close: () => Promise<void>;
};

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const fixture = newFixture();
  const scope = await Effect.runPromise(Scope.make());
  const db = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  await Effect.runPromise(seedSqlite(db, fixture));
  const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  return {
    fixture,
    claim: (identity) => run(db.transaction((tx) => providerOrganisationClaimSqlite(tx, identity))),
    claimAroundLink: async (account, member, organisationId) => {
      const claims: ProviderOrganisationClaim[] = [];
      await run(
        Effect.exit(
          db.transaction((tx) =>
            Effect.gen(function* () {
              claims.push(yield* providerOrganisationClaimSqlite(tx, account));
              yield* tx.insert(sqlite.memberIdentities).values({
                organisationId,
                userId: member,
                provider: account.provider,
                externalOrganisation: account.externalOrganisation,
                subject: account.subject,
              });
              claims.push(yield* providerOrganisationClaimSqlite(tx, account));
              return yield* Effect.fail(new Rollback());
            }),
          ),
        ),
      );
      return [claims[0]!, claims[1]!];
    },
    bindings: () => run(providerOrganisationBindingsSqlite(db)),
    release: (organisation, account) =>
      run(releaseProviderOrganisationSqlite(db, organisation, account)),
    auditRecords: async () =>
      (
        await run(
          db
            .select()
            .from(sqlite.auditLogs)
            .where(eq(sqlite.auditLogs.action, "memberIdentityUnlinked")),
        )
      ).map(auditRecord),
    failAuditRecords: () =>
      run(
        db.$client`CREATE TRIGGER forced_audit_failure BEFORE INSERT ON audit_logs WHEN NEW.action = 'memberIdentityUnlinked' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`.pipe(
          Effect.asVoid,
        ),
      ),
    restoreAuditRecords: () =>
      run(db.$client`DROP TRIGGER forced_audit_failure`.pipe(Effect.asVoid)),
    close: async () => {
      await run(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("provider_organisation_store");
  const fixture = newFixture();
  const layer = databaseLayer(database.url, 4);
  const run = <A, E>(program: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.runPromise(program.pipe(Effect.provide(layer)));
  await run(Effect.flatMap(Database, (db) => seedPostgres(db, fixture)));
  return {
    fixture,
    claim: (identity) =>
      run(
        Effect.flatMap(Database, (db) =>
          db.transaction((tx) => providerOrganisationClaim(tx, identity)),
        ),
      ),
    claimAroundLink: async (account, member, organisationId) => {
      const claims: ProviderOrganisationClaim[] = [];
      await run(
        Effect.exit(
          Effect.flatMap(Database, (db) =>
            db.transaction((tx) =>
              Effect.gen(function* () {
                claims.push(yield* providerOrganisationClaim(tx, account));
                yield* tx.insert(postgres.memberIdentities).values({
                  organisationId,
                  userId: member,
                  provider: account.provider,
                  externalOrganisation: account.externalOrganisation,
                  subject: account.subject,
                });
                claims.push(yield* providerOrganisationClaim(tx, account));
                return yield* Effect.fail(new Rollback());
              }),
            ),
          ),
        ),
      );
      return [claims[0]!, claims[1]!];
    },
    bindings: () => run(providerOrganisationBindings),
    release: (organisation, account) => run(releaseProviderOrganisation(organisation, account)),
    auditRecords: async () =>
      (
        await run(
          Effect.flatMap(Database, (db) =>
            db
              .select()
              .from(postgres.auditLogs)
              .where(eq(postgres.auditLogs.action, "memberIdentityUnlinked")),
          ),
        )
      ).map(auditRecord),
    failAuditRecords: () =>
      database.client
        .query(
          "CREATE FUNCTION forced_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced audit failure'; END $$; CREATE TRIGGER forced_audit_failure BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = 'memberIdentityUnlinked') EXECUTE FUNCTION forced_audit_failure();",
        )
        .then(() => undefined),
    restoreAuditRecords: () =>
      database.client
        .query(
          "DROP TRIGGER forced_audit_failure ON audit_logs; DROP FUNCTION forced_audit_failure();",
        )
        .then(() => undefined),
    close: () => database.drop(),
  };
}

const entra = (externalOrganisation: string, subject: string) =>
  ({ provider: "entra", externalOrganisation, subject }) as const;
const workos = (externalOrganisation: string, subject: string) =>
  ({ provider: "workos", externalOrganisation, subject }) as const;
const dev = (externalOrganisation: string, subject: string) =>
  ({ provider: "dev", externalOrganisation, subject }) as const;

const hubOrganisation: Organisation = { provider: "pairing", externalId: "hub" };
const tenantAAccount: Linked = { provider: "entra", externalOrganisation: "tenant-a" };
const workosBAccount: Linked = { provider: "workos", externalOrganisation: "workos-b" };

const ownTenantA: ProviderBinding = {
  organisation: { provider: "entra", externalId: "tenant-a" },
  provider: "entra",
  externalOrganisation: "tenant-a",
  accounts: 1,
  own: true,
};
const ownTenantOwn: ProviderBinding = {
  organisation: { provider: "entra", externalId: "tenant-own" },
  provider: "entra",
  externalOrganisation: "tenant-own",
  accounts: 1,
  own: true,
};
const hubTenantA: ProviderBinding = {
  organisation: { provider: "pairing", externalId: "hub" },
  provider: "entra",
  externalOrganisation: "tenant-a",
  accounts: 2,
  own: false,
};
const hubWorkosB: ProviderBinding = {
  organisation: { provider: "pairing", externalId: "hub" },
  provider: "workos",
  externalOrganisation: "workos-b",
  accounts: 1,
  own: false,
};
const otherHubWorkosX: ProviderBinding = {
  organisation: { provider: "pairing", externalId: "other-hub" },
  provider: "workos",
  externalOrganisation: "workos-x",
  accounts: 1,
  own: false,
};
const bindingsAtStart = [ownTenantA, ownTenantOwn, hubTenantA, hubWorkosB, otherHubWorkosX];

const bySubject = (a: AuditRecord, b: AuditRecord) =>
  String(a.changes.subject).localeCompare(String(b.changes.subject));

const unlinkRecord = (
  organisationId: string,
  memberId: string,
  subject: string,
  provider: string,
  externalOrganisation: string,
) => ({
  organisationId,
  actorType: "integration",
  actorDisplayName: "Provider bindings command",
  source: "cli",
  entityId: expect.any(String),
  changes: { memberId, provider, externalOrganisation, subject },
});

function storeTests(open: () => Promise<Backend>) {
  let backend: Backend;
  let f: Fixture;
  beforeAll(async () => {
    backend = await open();
    f = backend.fixture;
  });
  afterAll(async () => {
    await backend?.close();
  });

  test("reports an own organisation with members, and the binding it has elsewhere", async () => {
    expect(await backend.claim(entra("tenant-a", "stranger-sub"))).toEqual({
      link: undefined,
      signedIn: undefined,
      boundTo: f.hub,
      own: { id: f.tenantA, hasMembers: true },
    });
  });

  test("reports an own organisation with members and no binding, when nothing is linked", async () => {
    expect(await backend.claim(entra("tenant-own", "new-sub"))).toEqual({
      link: undefined,
      signedIn: undefined,
      boundTo: null,
      own: { id: f.tenantOwn, hasMembers: true },
    });
  });

  test("a link inside the own organisation signs its account in and binds nothing", async () => {
    expect(await backend.claim(entra("tenant-own", "fay-entra"))).toMatchObject({
      link: { userId: f.fay },
      signedIn: { linked: true, member: { id: f.fay } },
      boundTo: null,
      own: { id: f.tenantOwn, hasMembers: true },
    });
  });

  test("a link into another organisation carries the signed-in member and binds the organisation", async () => {
    expect(await backend.claim(entra("tenant-a", "bea-entra"))).toMatchObject({
      link: { userId: f.bea },
      signedIn: { linked: true, member: { id: f.bea, organisationId: f.hub } },
      boundTo: f.hub,
      own: { id: f.tenantA, hasMembers: true },
    });
    expect(await backend.claim(entra("tenant-a", "ada-sub"))).toMatchObject({
      link: undefined,
      signedIn: { linked: false, member: { id: f.ada } },
      boundTo: f.hub,
      own: { id: f.tenantA, hasMembers: true },
    });
  });

  test("links and bindings are scoped to their provider and external organisation", async () => {
    expect(await backend.claim(workos("workos-x", "dee-workos"))).toMatchObject({
      link: { userId: f.dee },
      signedIn: { linked: true, member: { id: f.dee } },
      boundTo: f.otherHub,
      own: null,
    });
    expect(await backend.claim(workos("tenant-a", "bea-entra"))).toEqual({
      link: undefined,
      signedIn: undefined,
      boundTo: null,
      own: null,
    });
    expect(await backend.claim(entra("tenant-b", "bea-entra"))).toEqual({
      link: undefined,
      signedIn: undefined,
      boundTo: null,
      own: null,
    });
  });

  test("an own organisation without members is still bound where its accounts are linked", async () => {
    expect(await backend.claim(workos("workos-b", "unknown-sub"))).toEqual({
      link: undefined,
      signedIn: undefined,
      boundTo: f.hub,
      own: { id: f.workosOwn, hasMembers: false },
    });
  });

  test("a provider whose accounts are never linked signs in its registered members only", async () => {
    expect(await backend.claim(dev("dev-c", "eli-sub"))).toMatchObject({
      link: undefined,
      signedIn: { linked: false, member: { id: f.eli } },
      boundTo: null,
      own: { id: f.dev, hasMembers: true },
    });
  });

  test("a provider organisation with no own organisation and no binding claims nothing", async () => {
    expect(await backend.claim(entra("tenant-unknown", "stranger-sub"))).toEqual({
      link: undefined,
      signedIn: undefined,
      boundTo: null,
      own: null,
    });
  });

  test("the claim reads the caller's write transaction, and a rolled back link is not seen", async () => {
    const [before, after] = await backend.claimAroundLink(
      entra("tenant-own", "late-sub"),
      f.gil,
      f.tenantOwn,
    );
    expect(before).toEqual({
      link: undefined,
      signedIn: undefined,
      boundTo: null,
      own: { id: f.tenantOwn, hasMembers: true },
    });
    expect(after).toMatchObject({
      link: { userId: f.gil },
      signedIn: { linked: true, member: { id: f.gil } },
      boundTo: null,
    });
    expect(await backend.claim(entra("tenant-own", "late-sub"))).toMatchObject({
      link: undefined,
      signedIn: undefined,
    });
  });

  test("groups linked accounts by the organisation they are linked in, and marks the own binding", async () => {
    expect(await backend.bindings()).toEqual(bindingsAtStart);
  });

  test("refuses to release an organisation that does not exist, and changes nothing", async () => {
    await expect(
      backend.release({ provider: "pairing", externalId: "missing" }, tenantAAccount),
    ).rejects.toBeInstanceOf(ReleaseRefused);
    expect(await backend.bindings()).toEqual(bindingsAtStart);
  });

  test("rolls back the unlinking when its audit record cannot be written", async () => {
    await backend.failAuditRecords();
    try {
      const failed = await backend.release(hubOrganisation, workosBAccount).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(failed).not.toBeInstanceOf(ReleaseRefused);
      expect(messages(failed)).toContain("forced audit failure");
      expect(await backend.bindings()).toEqual(bindingsAtStart);
      expect(await backend.auditRecords()).toEqual([]);
    } finally {
      await backend.restoreAuditRecords();
    }
  });

  test("releases only the named provider organisation's accounts from the named organisation", async () => {
    expect((await backend.release(hubOrganisation, tenantAAccount)).toSorted()).toEqual(
      [f.bea, f.cy].toSorted(),
    );
    expect(await backend.bindings()).toEqual([
      ownTenantA,
      ownTenantOwn,
      hubWorkosB,
      otherHubWorkosX,
    ]);
    expect((await backend.auditRecords()).toSorted(bySubject)).toEqual([
      unlinkRecord(f.hub, f.bea, "bea-entra", "entra", "tenant-a"),
      unlinkRecord(f.hub, f.cy, "cy-entra", "entra", "tenant-a"),
    ]);
  });

  test("releasing it again unlinks nothing and writes no further audit record", async () => {
    expect(await backend.release(hubOrganisation, tenantAAccount)).toEqual([]);
    expect(await backend.auditRecords()).toHaveLength(2);
  });

  test("releases the remaining provider organisation from the same organisation", async () => {
    expect(await backend.release(hubOrganisation, workosBAccount)).toEqual([f.cy]);
    expect(await backend.bindings()).toEqual([ownTenantA, ownTenantOwn, otherHubWorkosX]);
    expect(await backend.auditRecords()).toHaveLength(3);
  });
}

describe("provider organisation bindings on a migrated SQLite file", () => {
  storeTests(sqliteBackend);
});

describe.skipIf(!testDatabase)(
  "provider organisation bindings on a fresh PostgreSQL database",
  () => {
    storeTests(postgresBackend);
  },
);
