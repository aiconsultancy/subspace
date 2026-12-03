import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Exit, Scope } from "effect";
import type { VerifiedIdentity } from "../src/auth";
import { Database, databaseLayer } from "../src/db";
import { openSqlite } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member, signedInAs } from "../src/identity";
import type { Caller } from "../src/people";
import { problemTypes } from "../src/problems";
import * as postgres from "../src/schema";
import type {
  LinkedIdentityStore,
  LinkInsert,
  LinkValues,
} from "../src/stores/linked-identities/contract";
import {
  linkIdentityWith,
  linkTokenMaxAge,
  listIdentitiesWith,
  type Verify,
  unlinkIdentityWith,
} from "../src/stores/linked-identities/policy";
import { postgresLinkedIdentityStore } from "../src/stores/linked-identities/postgres";
import { sqliteLinkedIdentityStore } from "../src/stores/linked-identities/sqlite";
import { agentKey } from "./certificates";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * The linked-account policy on a migrated SQLite file and a fresh migrated PostgreSQL database,
 * with the same fictional people, provider organisations and tokens on each. Tokens reach the
 * policy through the verifier seam, and each is issued fresh so its age is real.
 */

type PgDb = (typeof Database)["Service"];
type Person = "ada" | "bea" | "cy" | "dee" | "fay" | "gus" | "hal" | "kay" | "lou";

const personNames: readonly Person[] = [
  "ada",
  "bea",
  "cy",
  "dee",
  "fay",
  "gus",
  "hal",
  "kay",
  "lou",
];
const homeOf: Record<Person, "hub" | "other" | "tenantOwn"> = {
  ada: "hub",
  bea: "hub",
  cy: "hub",
  dee: "other",
  fay: "tenantOwn",
  gus: "hub",
  hal: "hub",
  kay: "hub",
  lou: "hub",
};
const keys = Object.fromEntries(personNames.map((name) => [name, agentKey()])) as Record<
  Person,
  ReturnType<typeof agentKey>
>;

function newFixture() {
  const id = () => crypto.randomUUID();
  return {
    hub: id(),
    other: id(),
    tenantOwn: id(),
    person: Object.fromEntries(personNames.map((name) => [name, id()])) as Record<Person, string>,
    device: Object.fromEntries(personNames.map((name) => [name, id()])) as Record<Person, string>,
  };
}
type Fixture = ReturnType<typeof newFixture>;

function seedRows(f: Fixture) {
  return {
    organisations: [
      { id: f.hub, provider: "pairing" as const, externalId: "hub" },
      { id: f.other, provider: "pairing" as const, externalId: "other-hub" },
      { id: f.tenantOwn, provider: "entra" as const, externalId: "tenant-own" },
    ],
    people: personNames.map((name) => ({
      id: f.person[name],
      organisationId: f[homeOf[name]],
      subject: name === "fay" ? "fay-entra" : `${name}-sub`,
      displayName: name[0]!.toUpperCase() + name.slice(1),
      ...(name === "ada" ? { role: "admin" as const, tokenRole: "admin" as const } : {}),
    })),
    devices: personNames.map((name) => ({
      id: f.device[name],
      organisationId: f[homeOf[name]],
      userId: f.person[name],
      fingerprint: keys[name].fingerprint,
      algorithm: "EdDSA" as const,
      certificate: keys[name].certificate,
      publicKey: keys[name].publicKey.export({ type: "spki", format: "pem" }).toString(),
      scopes: ["api" as const],
    })),
  };
}

const now = () => Math.floor(Date.now() / 1000);

const issued = new Map<string, VerifiedIdentity>();
const verify: Verify = async (token) => issued.get(token) ?? null;

/** A fresh token for a fictional account, which the verifier seam answers with that account. */
function tokenFor(identity: VerifiedIdentity) {
  const token = crypto.randomUUID();
  issued.set(token, identity);
  return token;
}

function account(
  provider: "entra" | "workos",
  externalOrganisation: string,
  subject: string,
  options: { issuedAt?: number; tenantMember?: boolean } = {},
): VerifiedIdentity {
  return {
    provider,
    externalOrganisation,
    subject,
    expiresAt: now() + 3600,
    issuedAt: options.issuedAt ?? now(),
    claims: { roles: [], tenantMember: options.tenantMember ?? true },
  };
}

function caller(member: Member, device?: string): Caller {
  return {
    ...signedInAs(member, "provisioned"),
    tokenExpiresAt: now() + 600,
    ...(device ? { keyCredential: { id: device, scopes: ["api" as const] } } : {}),
  };
}

type Identity = {
  id: string;
  memberId: string;
  provider: string;
  externalOrganisation: string;
  subject: string;
  createdAt: string;
};
type Link = {
  id: string;
  userId: string;
  provider: string;
  externalOrganisation: string;
  subject: string;
};
type AuditRecord = {
  organisationId: string;
  actorType: string;
  actorDisplayName: string | null;
  source: string;
  entityId: string | null;
  summary: string;
  changes: Record<string, unknown>;
};

const auditRecord = (row: AuditRecord): AuditRecord => ({
  organisationId: row.organisationId,
  actorType: row.actorType,
  actorDisplayName: row.actorDisplayName,
  source: row.source,
  entityId: row.entityId,
  summary: row.summary,
  changes: row.changes,
});

/** Ends a transaction without committing it, so that its writes are rolled back. */
class Rollback extends Error {
  constructor(readonly outcome: LinkInsert) {
    super("rolled back");
  }
}

/** The text of an error and of the causes that its driver wrapped around the database's own. */
const messages = (error: unknown): string =>
  error instanceof Error
    ? [error.message, error.cause ? messages(error.cause) : ""].join(" ")
    : String(error);

type Settled<A> = { readonly value: A } | { readonly error: unknown };
const settle = <A>(effect: Effect.Effect<A, unknown>): Effect.Effect<Settled<A>> =>
  effect.pipe(
    Effect.map((value): Settled<A> => ({ value })),
    Effect.catch((error) => Effect.succeed<Settled<A>>({ error })),
  );

type Admin = {
  readonly members: () => Effect.Effect<Member[], unknown>;
  readonly links: () => Effect.Effect<Link[], unknown>;
  readonly audit: (action: string) => Effect.Effect<AuditRecord[], unknown>;
  readonly setRole: (memberId: string, role: "admin" | "member") => Effect.Effect<void, unknown>;
  readonly deactivate: (memberId: string) => Effect.Effect<void, unknown>;
  readonly revokeDevice: (deviceId: string) => Effect.Effect<void, unknown>;
  readonly failLinkAudit: () => Effect.Effect<void, unknown>;
  readonly restoreLinkAudit: () => Effect.Effect<void, unknown>;
};

type Backend = Admin & {
  readonly fixture: Fixture;
  readonly member: (person: Person) => Member;
  readonly link: (signedIn: Caller, token: string) => Effect.Effect<Identity, unknown>;
  readonly list: (
    signedIn: Caller,
    memberId: string | null,
  ) => Effect.Effect<{ items: Identity[] }, unknown>;
  readonly unlink: (
    signedIn: Caller,
    memberId: string | null,
    identityId: string,
  ) => Effect.Effect<Identity, unknown>;
  /** Always fails: with `Rollback` holding the outcome, or with the write's own failure. */
  readonly attemptInsert: (values: LinkValues) => Effect.Effect<never, unknown>;
  readonly close: () => Promise<void>;
};

function backendOf(options: {
  readonly fixture: Fixture;
  readonly members: Member[];
  readonly admin: Admin;
  readonly withStore: <A>(
    use: (store: LinkedIdentityStore) => Effect.Effect<A, unknown>,
  ) => Effect.Effect<A, unknown>;
  readonly close: () => Promise<void>;
}): Backend {
  const { withStore } = options;
  const memberOf = (person: Person) => {
    const row = options.members.find((member) => member.id === options.fixture.person[person]);
    if (!row) throw new Error(`no seeded member ${person}`);
    return row;
  };
  return {
    ...options.admin,
    fixture: options.fixture,
    member: memberOf,
    link: (signedIn, token) =>
      withStore((store) => linkIdentityWith(store, signedIn, token, verify)),
    list: (signedIn, memberId) =>
      withStore((store) => listIdentitiesWith(store, signedIn, memberId)),
    unlink: (signedIn, memberId, identityId) =>
      withStore((store) => unlinkIdentityWith(store, signedIn, memberId, identityId)),
    attemptInsert: (values) =>
      withStore((store) =>
        store.transaction((edits) =>
          Effect.flatMap(edits.insert(values), (outcome) => Effect.fail(new Rollback(outcome))),
        ),
      ),
    close: options.close,
  };
}

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const fixture = newFixture();
  const scope = await Effect.runPromise(Scope.make());
  const db = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const seed = seedRows(fixture);
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* db.insert(sqlite.organisations).values(seed.organisations);
      yield* db.insert(sqlite.users).values(seed.people);
      yield* db.insert(sqlite.agentCredentials).values(seed.devices);
    }),
  );
  const admin: Admin = {
    members: () => db.select().from(sqlite.users),
    links: () =>
      db
        .select({
          id: sqlite.memberIdentities.id,
          userId: sqlite.memberIdentities.userId,
          provider: sqlite.memberIdentities.provider,
          externalOrganisation: sqlite.memberIdentities.externalOrganisation,
          subject: sqlite.memberIdentities.subject,
        })
        .from(sqlite.memberIdentities)
        .pipe(Effect.map((rows) => rows.toSorted((a, b) => a.subject.localeCompare(b.subject)))),
    audit: (action) =>
      db
        .select()
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.action, action))
        .pipe(Effect.map((rows) => rows.map(auditRecord))),
    setRole: (memberId, role) =>
      db
        .update(sqlite.users)
        .set({ role })
        .where(eq(sqlite.users.id, memberId))
        .pipe(Effect.asVoid),
    deactivate: (memberId) =>
      db
        .update(sqlite.users)
        .set({ active: false })
        .where(eq(sqlite.users.id, memberId))
        .pipe(Effect.asVoid),
    revokeDevice: (deviceId) =>
      db
        .update(sqlite.agentCredentials)
        .set({ revokedAt: new Date() })
        .where(eq(sqlite.agentCredentials.id, deviceId))
        .pipe(Effect.asVoid),
    failLinkAudit: () =>
      db.$client`CREATE TRIGGER forced_audit_failure BEFORE INSERT ON audit_logs WHEN NEW.action = 'memberIdentityLinked' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`.pipe(
        Effect.asVoid,
      ),
    restoreLinkAudit: () => db.$client`DROP TRIGGER forced_audit_failure`.pipe(Effect.asVoid),
  };
  const members = await Effect.runPromise(admin.members());
  return backendOf({
    fixture,
    members,
    admin,
    withStore: (use) => use(sqliteLinkedIdentityStore(db)),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  });
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("linked_identities");
  const fixture = newFixture();
  const layer = databaseLayer(database.url, 4);
  const provide = <A, E>(program: Effect.Effect<A, E, Database>) =>
    program.pipe(Effect.provide(layer));
  const withDb = <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) =>
    provide(Effect.flatMap(Database, use));
  const seed = seedRows(fixture);
  await Effect.runPromise(
    withDb((db) =>
      Effect.gen(function* () {
        yield* db.insert(postgres.organisations).values(seed.organisations);
        yield* db.insert(postgres.users).values(seed.people);
        yield* db.insert(postgres.agentCredentials).values(seed.devices);
      }),
    ),
  );
  const admin: Admin = {
    members: () => withDb((db) => db.select().from(postgres.users)),
    links: () =>
      withDb((db) =>
        db
          .select({
            id: postgres.memberIdentities.id,
            userId: postgres.memberIdentities.userId,
            provider: postgres.memberIdentities.provider,
            externalOrganisation: postgres.memberIdentities.externalOrganisation,
            subject: postgres.memberIdentities.subject,
          })
          .from(postgres.memberIdentities),
      ).pipe(Effect.map((rows) => rows.toSorted((a, b) => a.subject.localeCompare(b.subject)))),
    audit: (action) =>
      withDb((db) =>
        db.select().from(postgres.auditLogs).where(eq(postgres.auditLogs.action, action)),
      ).pipe(Effect.map((rows) => rows.map(auditRecord))),
    setRole: (memberId, role) =>
      withDb((db) =>
        db.update(postgres.users).set({ role }).where(eq(postgres.users.id, memberId)),
      ).pipe(Effect.asVoid),
    deactivate: (memberId) =>
      withDb((db) =>
        db.update(postgres.users).set({ active: false }).where(eq(postgres.users.id, memberId)),
      ).pipe(Effect.asVoid),
    revokeDevice: (deviceId) =>
      withDb((db) =>
        db
          .update(postgres.agentCredentials)
          .set({ revokedAt: new Date() })
          .where(eq(postgres.agentCredentials.id, deviceId)),
      ).pipe(Effect.asVoid),
    failLinkAudit: () =>
      Effect.promise(() =>
        database.client.query(
          "CREATE FUNCTION forced_audit_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced audit failure'; END $$; CREATE TRIGGER forced_audit_failure BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = 'memberIdentityLinked') EXECUTE FUNCTION forced_audit_failure();",
        ),
      ).pipe(Effect.asVoid),
    restoreLinkAudit: () =>
      Effect.promise(() =>
        database.client.query(
          "DROP TRIGGER forced_audit_failure ON audit_logs; DROP FUNCTION forced_audit_failure();",
        ),
      ).pipe(Effect.asVoid),
  };
  const members = await Effect.runPromise(admin.members());
  return backendOf({
    fixture,
    members,
    admin,
    withStore: (use) =>
      provide(Effect.flatMap(Database, (db) => use(postgresLinkedIdentityStore(db)))),
    close: () => database.drop(),
  });
}

const unusable = {
  status: 400,
  type: problemTypes.identityTokenUnusable,
  detail:
    "This token cannot link an account. Sign in with WorkOS or Entra again and send the new access token within 10 minutes.",
};
const perProviderConflict = {
  status: 409,
  type: problemTypes.identityConflict,
  detail: "You have linked another Entra account. Unlink it first.",
};
const accountConflict = {
  status: 409,
  type: problemTypes.identityConflict,
  detail: "This account is linked to another member.",
};
const pairedDeviceRequired = {
  status: 403,
  detail: "Link a provider account from one of your paired devices.",
};
const adminRequired = {
  status: 403,
  detail:
    "An administrator links the first account of this provider organisation, which lets its accounts be linked here.",
};

function cases(open: () => Promise<Backend>) {
  let backend: Backend;
  let f: Fixture;
  let adaLink: Identity;
  let halLink: Identity;
  const as = (person: Person, paired = true) =>
    caller(backend.member(person), paired ? f.device[person] : undefined);
  const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

  beforeAll(async () => {
    backend = await open();
    f = backend.fixture;
  });
  afterAll(async () => {
    await backend?.close();
  });

  test("an administrator links the first account of an unbound provider organisation", () =>
    run(
      Effect.gen(function* () {
        const link = yield* backend.link(
          as("ada"),
          tokenFor(account("entra", "tenant-a", "ada-entra", { tenantMember: true })),
        );
        expect(link).toEqual({
          id: expect.any(String),
          memberId: f.person.ada,
          provider: "entra",
          externalOrganisation: "tenant-a",
          subject: "ada-entra",
          createdAt: expect.any(String),
        });
        adaLink = link;
        expect(yield* backend.links()).toEqual([
          {
            id: link.id,
            userId: f.person.ada,
            provider: "entra",
            externalOrganisation: "tenant-a",
            subject: "ada-entra",
          },
        ]);
        expect(yield* backend.audit("memberIdentityLinked")).toEqual([
          {
            organisationId: f.hub,
            actorType: "human",
            actorDisplayName: "Ada",
            source: "rest",
            entityId: link.id,
            summary: "Linked a provider account from a paired device.",
            changes: {
              memberId: f.person.ada,
              provider: "entra",
              externalOrganisation: "tenant-a",
              subject: "ada-entra",
              credentialId: f.device.ada,
            },
          },
        ]);
      }),
    ));

  test("linking the same account again returns that link and writes nothing", () =>
    run(
      Effect.gen(function* () {
        expect(
          yield* backend.link(as("ada"), tokenFor(account("entra", "tenant-a", "ada-entra"))),
        ).toEqual(adaLink);
        expect(yield* backend.links()).toHaveLength(1);
        expect(yield* backend.audit("memberIdentityLinked")).toHaveLength(1);
      }),
    ));

  test("a second account of the same provider is refused and nothing is written", () =>
    run(
      Effect.gen(function* () {
        expect(
          yield* Effect.flip(
            backend.link(as("ada"), tokenFor(account("entra", "tenant-a", "ada-entra-2"))),
          ),
        ).toMatchObject(perProviderConflict);
        expect(yield* backend.links()).toHaveLength(1);
        expect(yield* backend.audit("memberIdentityLinked")).toHaveLength(1);
      }),
    ));

  test("an account linked to another member, registered as a member, or the caller's own sign-in is refused", () =>
    run(
      Effect.gen(function* () {
        expect(
          yield* Effect.flip(
            backend.link(as("bea"), tokenFor(account("entra", "tenant-a", "ada-entra"))),
          ),
        ).toMatchObject(accountConflict);
        expect(
          yield* Effect.flip(
            backend.link(as("bea"), tokenFor(account("entra", "tenant-own", "fay-entra"))),
          ),
        ).toMatchObject({
          status: 409,
          type: problemTypes.identityConflict,
          detail: "This account is registered as a member already. Sign in with it there instead.",
        });
        expect(
          yield* Effect.flip(
            backend.link(as("fay"), tokenFor(account("entra", "tenant-own", "fay-entra"))),
          ),
        ).toMatchObject({
          status: 409,
          type: problemTypes.identityConflict,
          detail:
            "This account is already your sign-in: it signs you in as this member, so there is nothing to link.",
        });
        expect(yield* backend.links()).toHaveLength(1);
      }),
    ));

  test("a provider organisation bound elsewhere, or with its own members, is refused", () =>
    run(
      Effect.gen(function* () {
        expect(
          yield* Effect.flip(
            backend.link(as("dee"), tokenFor(account("entra", "tenant-a", "dee-entra"))),
          ),
        ).toMatchObject({
          status: 409,
          type: problemTypes.identityConflict,
          detail: "Accounts of this provider organisation are linked into another organisation.",
        });
        expect(
          yield* Effect.flip(
            backend.link(as("bea"), tokenFor(account("entra", "tenant-own", "stranger-entra"))),
          ),
        ).toMatchObject({
          status: 409,
          type: problemTypes.identityConflict,
          detail:
            "This provider organisation has its own Subspace organisation with members. Sign in there instead.",
        });
      }),
    ));

  test("a member who is not an administrator cannot bind the first account of a provider organisation", () =>
    run(
      Effect.gen(function* () {
        expect(
          yield* Effect.flip(
            backend.link(as("bea"), tokenFor(account("workos", "workos-c", "bea-workos"))),
          ),
        ).toMatchObject(adminRequired);
      }),
    ));

  test("an administrator binds a tenant only with a member's account, never a guest's", () =>
    run(
      Effect.gen(function* () {
        expect(
          yield* Effect.flip(
            backend.link(
              as("ada"),
              tokenFor(account("entra", "tenant-b", "guest-entra", { tenantMember: false })),
            ),
          ),
        ).toMatchObject({
          status: 403,
          detail:
            "Only a member of the tenant links its first account here, not a guest, and the access token must say so with the optional acct claim. Add acct to the API's access token and use a member's account.",
        });
      }),
    ));

  test("a link needs one of the caller's paired devices, and an agent's credential does not link", () =>
    run(
      Effect.gen(function* () {
        const token = () => tokenFor(account("entra", "tenant-a", "ada-entra"));
        expect(yield* Effect.flip(backend.link(as("ada", false), token()))).toMatchObject(
          pairedDeviceRequired,
        );
        expect(
          yield* Effect.flip(backend.link({ ...as("ada"), agentRank: "captain" }, token())),
        ).toMatchObject(pairedDeviceRequired);
        expect(yield* backend.links()).toHaveLength(1);
      }),
    ));

  test("a token that is stale, from the future, unissued, from another provider or for a key-only subject links nothing", () =>
    run(
      Effect.gen(function* () {
        const bea = as("bea");
        expect(
          yield* Effect.flip(
            backend.link(
              bea,
              tokenFor(
                account("entra", "tenant-a", "bea-entra", {
                  issuedAt: now() - linkTokenMaxAge - 1,
                }),
              ),
            ),
          ),
        ).toMatchObject(unusable);
        expect(
          yield* Effect.flip(
            backend.link(
              bea,
              tokenFor(account("entra", "tenant-a", "bea-entra", { issuedAt: now() + 120 })),
            ),
          ),
        ).toMatchObject(unusable);
        expect(
          yield* Effect.flip(
            backend.link(
              bea,
              tokenFor({ ...account("entra", "tenant-a", "bea-entra"), issuedAt: undefined }),
            ),
          ),
        ).toMatchObject(unusable);
        expect(
          yield* Effect.flip(
            backend.link(
              bea,
              tokenFor({ ...account("entra", "tenant-a", "bea-entra"), provider: "pairing" }),
            ),
          ),
        ).toMatchObject(unusable);
        expect(
          yield* Effect.flip(
            backend.link(bea, tokenFor(account("entra", "tenant-a", "subspace-agent:ghost"))),
          ),
        ).toMatchObject(unusable);
        expect(yield* Effect.flip(backend.link(bea, "never-issued"))).toMatchObject(unusable);
        expect(yield* backend.links()).toHaveLength(1);
      }),
    ));

  test("a device revoked after it signed in, or a deactivated member, links nothing", () =>
    run(
      Effect.gen(function* () {
        const fay = as("fay");
        yield* backend.revokeDevice(f.device.fay);
        expect(
          yield* Effect.flip(
            backend.link(fay, tokenFor(account("workos", "workos-c", "fay-workos"))),
          ),
        ).toMatchObject({
          status: 403,
          detail: "The key credential that signed this request was revoked.",
        });
        yield* backend.deactivate(f.person.cy);
        expect(
          yield* Effect.flip(
            backend.link(as("cy"), tokenFor(account("entra", "tenant-a", "cy-entra"))),
          ),
        ).toMatchObject({
          status: 403,
          detail: "An active organisation membership is required.",
        });
        expect(yield* backend.links()).toHaveLength(1);
      }),
    ));

  test("the stored role is rechecked: an administrator demoted since signing in cannot bind", () =>
    run(
      Effect.gen(function* () {
        const ada = as("ada");
        yield* backend.setRole(f.person.ada, "member");
        try {
          expect(
            yield* Effect.flip(
              backend.link(ada, tokenFor(account("workos", "workos-c", "ada-workos"))),
            ),
          ).toMatchObject(adminRequired);
        } finally {
          yield* backend.setRole(f.person.ada, "admin");
        }
      }),
    ));

  test("lists are the caller's own or an administrator's, and refuse everyone else", () =>
    run(
      Effect.gen(function* () {
        expect(yield* backend.list(as("ada"), null)).toEqual({ items: [adaLink] });
        expect(yield* backend.list(as("ada"), f.person.ada.toUpperCase())).toEqual({
          items: [adaLink],
        });
        expect(yield* backend.list(as("ada"), f.person.bea)).toEqual({ items: [] });
        expect(yield* Effect.flip(backend.list(as("bea"), f.person.ada))).toMatchObject({
          status: 403,
          detail: "Another member's devices and accounts are managed by an administrator.",
        });
        expect(yield* Effect.flip(backend.list(as("ada"), f.person.dee))).toMatchObject({
          status: 404,
          detail: "Member was not found. Use a person's userId from the users list.",
        });
        expect(yield* Effect.flip(backend.list(as("ada"), crypto.randomUUID()))).toMatchObject({
          status: 404,
        });
        expect(
          yield* Effect.flip(backend.list({ ...as("ada"), agentRank: "captain" }, null)),
        ).toMatchObject({
          status: 403,
          detail:
            "An agent has no devices or linked accounts: its key credentials are under its credentials routes.",
        });
      }),
    ));

  test("an audit write that fails rolls back the link it records, and the account then links", () =>
    run(
      Effect.gen(function* () {
        const token = () => tokenFor(account("entra", "tenant-a", "gus-entra"));
        yield* backend.failLinkAudit();
        const failed = yield* Effect.flip(backend.link(as("gus"), token())).pipe(
          Effect.tap(() => backend.restoreLinkAudit()),
        );
        expect(messages(failed)).toContain("forced audit failure");
        expect((yield* backend.links()).filter((link) => link.userId === f.person.gus)).toEqual([]);
        expect(yield* backend.audit("memberIdentityLinked")).toHaveLength(1);
        const linked = yield* backend.link(as("gus"), token());
        expect(linked).toMatchObject({ memberId: f.person.gus, subject: "gus-entra" });
      }),
    ));

  test("racing links of two accounts by one member leave one link and refuse the other", () =>
    run(
      Effect.gen(function* () {
        const outcomes = yield* Effect.all(
          [
            settle(backend.link(as("hal"), tokenFor(account("entra", "tenant-a", "hal-entra-1")))),
            settle(backend.link(as("hal"), tokenFor(account("entra", "tenant-a", "hal-entra-2")))),
          ],
          { concurrency: "unbounded" },
        );
        const won = outcomes.filter((outcome) => "value" in outcome);
        const lost = outcomes.filter((outcome) => "error" in outcome);
        expect(won).toHaveLength(1);
        expect(lost).toEqual([{ error: expect.objectContaining(perProviderConflict) }]);
        halLink = (won[0] as { value: Identity }).value;
      }),
    ));

  test("racing links of one account by two members leave it with the first", () =>
    run(
      Effect.gen(function* () {
        const outcomes = yield* Effect.all(
          [
            settle(backend.link(as("kay"), tokenFor(account("entra", "tenant-a", "shared-entra")))),
            settle(backend.link(as("lou"), tokenFor(account("entra", "tenant-a", "shared-entra")))),
          ],
          { concurrency: "unbounded" },
        );
        const won = outcomes.filter((outcome) => "value" in outcome);
        const lost = outcomes.filter((outcome) => "error" in outcome);
        expect(won).toHaveLength(1);
        expect(lost).toEqual([{ error: expect.objectContaining(accountConflict) }]);
        const owner = (won[0] as { value: Identity }).value.memberId;
        expect([f.person.kay, f.person.lou]).toContain(owner);
      }),
    ));

  test("racing links of an account its member has linked return the same link to each", () =>
    run(
      Effect.gen(function* () {
        const outcomes = yield* Effect.all(
          [
            settle(
              backend.link(as("hal"), tokenFor(account("entra", "tenant-a", halLink.subject))),
            ),
            settle(
              backend.link(as("hal"), tokenFor(account("entra", "tenant-a", halLink.subject))),
            ),
          ],
          { concurrency: "unbounded" },
        );
        expect(outcomes).toEqual([{ value: halLink }, { value: halLink }]);
      }),
    ));

  test("an insert reports the uniqueness that refused it, and passes any other write failure on", () =>
    run(
      Effect.gen(function* () {
        const before = yield* backend.links();
        const provider = yield* Effect.flip(
          backend.attemptInsert({
            organisationId: f.hub,
            userId: f.person.ada,
            provider: "entra",
            externalOrganisation: "tenant-a",
            subject: "classify-entra",
          }),
        );
        expect(provider).toBeInstanceOf(Rollback);
        expect((provider as Rollback).outcome).toEqual({ conflict: "provider" });
        const account = yield* Effect.flip(
          backend.attemptInsert({
            organisationId: f.hub,
            userId: f.person.cy,
            provider: "entra",
            externalOrganisation: "tenant-a",
            subject: "ada-entra",
          }),
        );
        expect(account).toBeInstanceOf(Rollback);
        expect((account as Rollback).outcome).toEqual({ conflict: "account" });
        const unrelated = yield* Effect.flip(
          backend.attemptInsert({
            organisationId: crypto.randomUUID(),
            userId: f.person.ada,
            provider: "entra",
            externalOrganisation: "tenant-a",
            subject: "classify-missing-organisation",
          }),
        );
        expect(unrelated).not.toBeInstanceOf(Rollback);
        expect(yield* backend.links()).toEqual(before);
      }),
    ));

  test("unlinking removes one account and audits it, a repeat finds nothing, and route IDs ignore case", () =>
    run(
      Effect.gen(function* () {
        const beaLink = yield* backend.link(
          as("bea"),
          tokenFor(account("entra", "tenant-a", "bea-entra")),
        );
        expect(yield* backend.unlink(as("bea"), null, beaLink.id.toUpperCase())).toEqual(beaLink);
        expect(yield* Effect.flip(backend.unlink(as("bea"), null, beaLink.id))).toMatchObject({
          status: 404,
          detail: "Linked account was not found. Use an ID from the member's accounts.",
        });
        expect(
          yield* Effect.flip(backend.unlink(as("bea"), f.person.ada, adaLink.id)),
        ).toMatchObject({
          status: 403,
          detail: "Another member's devices and accounts are managed by an administrator.",
        });
        expect(
          yield* Effect.flip(backend.unlink(as("ada"), f.person.bea, adaLink.id)),
        ).toMatchObject({
          status: 404,
        });
        expect(yield* backend.audit("memberIdentityUnlinked")).toEqual([
          expect.objectContaining({
            entityId: beaLink.id,
            summary: "Unlinked one of their provider accounts.",
            changes: {
              memberId: f.person.bea,
              provider: "entra",
              externalOrganisation: "tenant-a",
              subject: "bea-entra",
            },
          }),
        ]);
      }),
    ));

  test("an administrator unlinks a member's account, audited as theirs", () =>
    run(
      Effect.gen(function* () {
        const beaLink = yield* backend.link(
          as("bea"),
          tokenFor(account("entra", "tenant-a", "bea-entra")),
        );
        expect(yield* backend.unlink(as("ada"), f.person.bea.toUpperCase(), beaLink.id)).toEqual(
          beaLink,
        );
        const unlinks = yield* backend.audit("memberIdentityUnlinked");
        expect(unlinks.at(-1)).toMatchObject({
          entityId: beaLink.id,
          summary: "Unlinked a member's provider account.",
          changes: { memberId: f.person.bea },
        });
      }),
    ));

  test("unlinking the last account of a provider organisation releases its binding", () =>
    run(
      Effect.gen(function* () {
        const workos = yield* backend.link(
          as("ada"),
          tokenFor(account("workos", "workos-d", "ada-workos")),
        );
        expect(workos).toMatchObject({ provider: "workos", externalOrganisation: "workos-d" });
        yield* backend.unlink(as("ada"), null, workos.id);
        expect(
          yield* Effect.flip(
            backend.link(as("dee"), tokenFor(account("workos", "workos-d", "dee-workos"))),
          ),
        ).toMatchObject(adminRequired);
      }),
    ));
}

describe("SQLite linked identities store", () => {
  cases(sqliteBackend);
});

describe.skipIf(!testDatabase)("PostgreSQL linked identities store", () => {
  cases(postgresBackend);
});
