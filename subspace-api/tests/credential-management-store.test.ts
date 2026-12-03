import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Result } from "effect";
import { type AgentKey, agentKey } from "./certificates";
import { type ParsedCertificate, parseCertificate } from "../src/agent-keys";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { isProblem } from "../src/problems";
import * as postgres from "../src/schema";
import type { CredentialStore } from "../src/stores/credential-management/contract";
import {
  addCredentialWith,
  listCredentialsWith,
  registerCertificate,
  revokeCredentialWith,
} from "../src/stores/credential-management/policy";
import { credentialStorePostgres } from "../src/stores/credential-management/postgres";
import { credentialStoreSqlite } from "../src/stores/credential-management/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

interface StoredCredential {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly fingerprint: string;
  readonly revoked: boolean;
}

interface People {
  readonly admin: Member;
  readonly editor: Member;
  readonly agent: Member;
  readonly otherAgent: Member;
  readonly foreignAdmin: Member;
  readonly foreignAgent: Member;
}

interface Backend {
  readonly store: CredentialStore;
  readonly people: People;
  readonly credentials: Effect.Effect<readonly StoredCredential[], unknown>;
  readonly auditCount: (action: string) => Effect.Effect<number, unknown>;
  readonly failAudit: (action: string) => Effect.Effect<void, unknown>;
  readonly restoreAudit: (action: string) => Effect.Effect<void, unknown>;
  readonly invite: (organisationId: string, userId: string) => Effect.Effect<string, unknown>;
}

const id = () => crypto.randomUUID();

/** Two organisations, each with an administrator, a member and an agent; the foreign agent shares the name of an agent here. */
function fixture() {
  const org = id();
  const foreign = id();
  const ids = {
    registrar: id(),
    foreignRegistrar: id(),
    admin: id(),
    editor: id(),
    foreignAdmin: id(),
    agent: "00000000-0000-4000-8000-0000000000ac",
    otherAgent: id(),
    foreignAgent: id(),
  };
  const subject = (value: string) => `${value}@example.com`;
  const agent = (value: string, organisationId: string, name: string, sponsor: string) => ({
    id: value,
    organisationId,
    subject: subject(value),
    ...agentNameValues({ name: name }),
    agentRank: "captain" as const,
    agentFleet: "keys",
    agentModel: "example-model",
    registeredById: sponsor,
    agentIrcNick: name.toLowerCase().replaceAll(" ", "-"),
    username: name.toLowerCase().replaceAll(" ", "-"),
  });
  return {
    org,
    foreign,
    organisations: [org, foreign].map((value) => ({
      id: value,
      provider: "dev" as const,
      externalId: value,
    })),
    sponsors: [
      {
        id: ids.registrar,
        organisationId: org,
        subject: subject(ids.registrar),
        displayName: "Registrar",
      },
      {
        id: ids.foreignRegistrar,
        organisationId: foreign,
        subject: subject(ids.foreignRegistrar),
        displayName: "Foreign registrar",
      },
    ],
    people: [
      {
        id: ids.admin,
        organisationId: org,
        subject: subject(ids.admin),
        displayName: "Admin",
        role: "admin" as const,
      },
      { id: ids.editor, organisationId: org, subject: subject(ids.editor), displayName: "Editor" },
      {
        id: ids.foreignAdmin,
        organisationId: foreign,
        subject: subject(ids.foreignAdmin),
        displayName: "Foreign admin",
        role: "admin" as const,
      },
    ],
    agents: [
      agent(ids.agent, org, "Captain Keys", ids.registrar),
      agent(ids.otherAgent, org, "Captain Other", ids.registrar),
      agent(ids.foreignAgent, foreign, "Captain Keys", ids.foreignRegistrar),
    ],
    ids,
  };
}

const digest = () => createHash("sha256").update(crypto.randomUUID()).digest("hex");

const invitePayload = (organisationId: string, userId: string) => ({
  tokenHash: digest(),
  organisationId,
  userId,
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
});

function sqliteBackend(db: SqliteDatabase): Effect.Effect<Backend, unknown> {
  return Effect.gen(function* () {
    const rows = fixture();
    yield* db.insert(sqlite.organisations).values(rows.organisations);
    yield* db.insert(sqlite.users).values(rows.sponsors);
    yield* db.insert(sqlite.users).values(rows.people);
    yield* db.insert(sqlite.users).values(rows.agents);
    const member = (value: string) =>
      db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.id, value))
        .pipe(Effect.map(([row]) => row!));
    return {
      store: credentialStoreSqlite(db),
      people: {
        admin: yield* member(rows.ids.admin),
        editor: yield* member(rows.ids.editor),
        agent: yield* member(rows.ids.agent),
        otherAgent: yield* member(rows.ids.otherAgent),
        foreignAdmin: yield* member(rows.ids.foreignAdmin),
        foreignAgent: yield* member(rows.ids.foreignAgent),
      },
      credentials: db
        .select({
          id: sqlite.agentCredentials.id,
          organisationId: sqlite.agentCredentials.organisationId,
          userId: sqlite.agentCredentials.userId,
          fingerprint: sqlite.agentCredentials.fingerprint,
          revokedAt: sqlite.agentCredentials.revokedAt,
        })
        .from(sqlite.agentCredentials)
        .pipe(
          Effect.map((credentials) =>
            credentials.map((credential) => ({
              id: credential.id,
              organisationId: credential.organisationId,
              userId: credential.userId,
              fingerprint: credential.fingerprint,
              revoked: credential.revokedAt !== null,
            })),
          ),
        ),
      auditCount: (action) =>
        db
          .select({ id: sqlite.auditLogs.id })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.action, action))
          .pipe(Effect.map((rows) => rows.length)),
      failAudit: (action) =>
        db.$client
          .unsafe(
            `CREATE TRIGGER fail_audit_${action} BEFORE INSERT ON audit_logs WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'forced failure'); END`,
          )
          .pipe(Effect.asVoid),
      restoreAudit: (action) =>
        db.$client.unsafe(`DROP TRIGGER fail_audit_${action}`).pipe(Effect.asVoid),
      invite: (organisationId, userId) =>
        db
          .insert(sqlite.pairingInvites)
          .values(invitePayload(organisationId, userId))
          .returning({ id: sqlite.pairingInvites.id })
          .pipe(Effect.map(([row]) => row!.id)),
    } satisfies Backend;
  });
}

function postgresBackend(
  db: PgDb,
  client: { query: (text: string) => Promise<unknown> },
): Effect.Effect<Backend, unknown> {
  return Effect.gen(function* () {
    const rows = fixture();
    yield* db.insert(postgres.organisations).values(rows.organisations);
    yield* db.insert(postgres.users).values(rows.sponsors);
    yield* db.insert(postgres.users).values(rows.people);
    yield* db.insert(postgres.users).values(rows.agents);
    const member = (value: string) =>
      db
        .select()
        .from(postgres.users)
        .where(eq(postgres.users.id, value))
        .pipe(Effect.map(([row]) => row!));
    return {
      store: credentialStorePostgres(db),
      people: {
        admin: yield* member(rows.ids.admin),
        editor: yield* member(rows.ids.editor),
        agent: yield* member(rows.ids.agent),
        otherAgent: yield* member(rows.ids.otherAgent),
        foreignAdmin: yield* member(rows.ids.foreignAdmin),
        foreignAgent: yield* member(rows.ids.foreignAgent),
      },
      credentials: db
        .select({
          id: postgres.agentCredentials.id,
          organisationId: postgres.agentCredentials.organisationId,
          userId: postgres.agentCredentials.userId,
          fingerprint: postgres.agentCredentials.fingerprint,
          revokedAt: postgres.agentCredentials.revokedAt,
        })
        .from(postgres.agentCredentials)
        .pipe(
          Effect.map((credentials) =>
            credentials.map((credential) => ({
              id: credential.id,
              organisationId: credential.organisationId,
              userId: credential.userId,
              fingerprint: credential.fingerprint,
              revoked: credential.revokedAt !== null,
            })),
          ),
        ),
      auditCount: (action) =>
        db
          .select({ id: postgres.auditLogs.id })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.action, action))
          .pipe(Effect.map((rows) => rows.length)),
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
      invite: (organisationId, userId) =>
        db
          .insert(postgres.pairingInvites)
          .values(invitePayload(organisationId, userId))
          .returning({ id: postgres.pairingInvites.id })
          .pipe(Effect.map(([row]) => row!.id)),
    } satisfies Backend;
  });
}

async function parsed(key: AgentKey): Promise<ParsedCertificate> {
  const check = await parseCertificate(key.certificate);
  if (!check.ok) throw new Error("a fictional certificate must parse");
  return check.certificate;
}

const certify = (key: AgentKey) => Effect.promise(() => parsed(key));

const add = (
  backend: Backend,
  member: Member,
  agentId: string,
  key: AgentKey,
  scopes: ("api" | "irc")[] = ["api"],
) => addCredentialWith(backend.store, member, agentId, { certificate: key.certificate, scopes });

const list = (backend: Backend, member: Member, agentId: string) =>
  listCredentialsWith(backend.store, member, agentId);

const revoke = (backend: Backend, member: Member, agentId: string, credentialId: string) =>
  revokeCredentialWith(backend.store, member, agentId, credentialId);

const expectRefusal = (error: unknown, status: number, detail?: string) => {
  expect(error).toMatchObject({ status, ...(detail ? { detail } : {}) });
};

type Run = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

const activeDetail = "This certificate is already registered.";
const revokedDetail = "This certificate was revoked. Generate a new key and certificate.";

function cases(run: Run) {
  test("a certificate is active once, in any organisation, and its scopes are stored sorted", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent, otherAgent, foreignAdmin, foreignAgent } = backend.people;
        const key = agentKey("ed25519");
        const created = yield* add(backend, admin, agent.id, key, ["irc", "api"]);
        expect(created).toMatchObject({
          agentId: agent.id,
          fingerprint: key.fingerprint,
          algorithm: "EdDSA",
          scopes: ["api", "irc"],
          revokedAt: null,
          createdByUserId: admin.id,
        });
        expectRefusal(yield* Effect.flip(add(backend, admin, agent.id, key)), 409, activeDetail);
        expectRefusal(
          yield* Effect.flip(add(backend, admin, otherAgent.id, key)),
          409,
          activeDetail,
        );
        expectRefusal(
          yield* Effect.flip(add(backend, foreignAdmin, foreignAgent.id, key)),
          409,
          activeDetail,
        );
        expect(yield* backend.credentials).toEqual([
          {
            id: created.id,
            organisationId: admin.organisationId,
            userId: agent.id,
            fingerprint: key.fingerprint,
            revoked: false,
          },
        ]);
        expect(yield* backend.auditCount("agentCredentialAdded")).toBe(1);
      }),
    ));

  test("a key revoked in its organisation is refused there, but registers in another", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent, otherAgent, foreignAdmin, foreignAgent } = backend.people;
        const key = agentKey("p256");
        const first = yield* add(backend, admin, agent.id, key);
        yield* revoke(backend, admin, agent.id, first.id);
        expectRefusal(yield* Effect.flip(add(backend, admin, agent.id, key)), 409, revokedDetail);
        expectRefusal(
          yield* Effect.flip(add(backend, admin, otherAgent.id, key)),
          409,
          revokedDetail,
        );
        const elsewhere = yield* add(backend, foreignAdmin, foreignAgent.id, key);
        expect(elsewhere).toMatchObject({ agentId: foreignAgent.id, revokedAt: null });
        expectRefusal(yield* Effect.flip(add(backend, admin, agent.id, key)), 409, activeDetail);
      }),
    ));

  test("lists an agent's credentials, revoked ones included, to administrators of its organisation", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, editor, agent, foreignAdmin } = backend.people;
        const first = yield* add(backend, admin, agent.id, agentKey("ed25519"));
        const second = yield* add(backend, admin, agent.id, agentKey("p256"));
        yield* revoke(backend, admin, agent.id, first.id);
        const { items } = yield* list(backend, admin, agent.id);
        expect(items.map((item) => item.id).sort()).toEqual([first.id, second.id].sort());
        expect(items.find((item) => item.id === first.id)?.revokedAt).not.toBeNull();
        expect(items).toEqual(
          [...items].sort(
            (a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
          ),
        );
        expectRefusal(yield* Effect.flip(list(backend, editor, agent.id)), 403);
        expectRefusal(yield* Effect.flip(list(backend, foreignAdmin, agent.id)), 404);
        expectRefusal(yield* Effect.flip(list(backend, admin, admin.id)), 404);
      }),
    ));

  test("refuses non-administrators and other organisations' agents, and leaves the credential active", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, editor, agent, otherAgent, foreignAdmin } = backend.people;
        const created = yield* add(backend, admin, agent.id, agentKey("ed25519"));
        expectRefusal(yield* Effect.flip(add(backend, editor, agent.id, agentKey("p256"))), 403);
        expectRefusal(yield* Effect.flip(revoke(backend, editor, agent.id, created.id)), 403);
        expectRefusal(yield* Effect.flip(revoke(backend, foreignAdmin, agent.id, created.id)), 404);
        expectRefusal(yield* Effect.flip(revoke(backend, admin, otherAgent.id, created.id)), 404);
        expectRefusal(yield* Effect.flip(revoke(backend, admin, agent.id, id())), 404);
        expectRefusal(yield* Effect.flip(revoke(backend, admin, admin.id, created.id)), 404);
        expect((yield* backend.credentials).map((credential) => credential.revoked)).toEqual([
          false,
        ]);
      }),
    ));

  test("revokes once, audits the revocation, and answers a repeat with the same record", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent } = backend.people;
        const upperAgent = agent.id.toUpperCase();
        const created = yield* add(backend, admin, upperAgent, agentKey("ed25519"));
        expect(created.agentId).toBe(agent.id);
        expect((yield* list(backend, admin, upperAgent)).items).toEqual([created]);
        const first = yield* revoke(backend, admin, upperAgent, created.id.toUpperCase());
        expect(first).toMatchObject({
          id: created.id,
          revokedAt: expect.any(String),
          revokedByUserId: admin.id,
        });
        expect(yield* revoke(backend, admin, agent.id, created.id)).toEqual(first);
        expect(yield* backend.auditCount("agentCredentialRevoked")).toBe(1);
      }),
    ));

  test("two registrations of one certificate leave one winner", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent, otherAgent } = backend.people;
        const key = agentKey("ed25519");
        const results = yield* Effect.all(
          [add(backend, admin, agent.id, key), add(backend, admin, otherAgent.id, key)].map(
            (attempt) => Effect.result(attempt),
          ),
          { concurrency: "unbounded" },
        );
        expect(results.filter(Result.isSuccess)).toHaveLength(1);
        expect(results.filter(Result.isFailure).map((result) => result.failure)).toMatchObject([
          { status: 409, detail: activeDetail },
        ]);
        expect(yield* backend.credentials).toHaveLength(1);
      }),
    ));

  test("registrations of one certificate in two organisations leave one winner", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent, foreignAdmin, foreignAgent } = backend.people;
        const key = agentKey("p256");
        const results = yield* Effect.all(
          [
            add(backend, admin, agent.id, key),
            add(backend, foreignAdmin, foreignAgent.id, key),
          ].map((attempt) => Effect.result(attempt)),
          { concurrency: "unbounded" },
        );
        expect(results.filter(Result.isSuccess)).toHaveLength(1);
        expect(results.filter(Result.isFailure).map((result) => result.failure)).toMatchObject([
          { status: 409, detail: activeDetail },
        ]);
        expect(yield* backend.credentials).toHaveLength(1);
      }),
    ));

  test("a registration whose audit row cannot be written leaves no credential", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent } = backend.people;
        const key = agentKey("ed25519");
        yield* backend.failAudit("agentCredentialAdded");
        const failure = yield* Effect.flip(add(backend, admin, agent.id, key));
        expect(isProblem(failure)).toBe(false);
        expect(yield* backend.credentials).toEqual([]);
        yield* backend.restoreAudit("agentCredentialAdded");
        expect(yield* add(backend, admin, agent.id, key)).toMatchObject({
          fingerprint: key.fingerprint,
        });
        expect(yield* backend.auditCount("agentCredentialAdded")).toBe(1);
      }),
    ));

  test("a revocation whose audit row cannot be written leaves the credential active", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent } = backend.people;
        const created = yield* add(backend, admin, agent.id, agentKey("ed25519"));
        yield* backend.failAudit("agentCredentialRevoked");
        const failure = yield* Effect.flip(revoke(backend, admin, agent.id, created.id));
        expect(isProblem(failure)).toBe(false);
        expect(yield* backend.credentials).toEqual([
          expect.objectContaining({ id: created.id, revoked: false }),
        ]);
        yield* backend.restoreAudit("agentCredentialRevoked");
        expect(yield* revoke(backend, admin, agent.id, created.id)).toMatchObject({
          revokedAt: expect.any(String),
        });
      }),
    ));

  test("an unrelated constraint failure surfaces as an error, never as a conflict", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent, otherAgent } = backend.people;
        const organisationId = admin.organisationId;
        const spent = yield* backend.invite(organisationId, agent.id);
        const first = yield* certify(agentKey("ed25519"));
        const registration = (certificate: ParsedCertificate, userId: string) =>
          backend.store.transaction(
            (tx) =>
              registerCertificate(tx, {
                organisationId,
                userId,
                certificate,
                scopes: ["api"],
                pairingInviteId: spent,
              }),
            organisationId,
          );
        expect(yield* registration(first, agent.id)).toMatchObject({
          fingerprint: first.fingerprint,
          pairingInviteId: spent,
        });

        const second = yield* certify(agentKey("p256"));
        const reused = yield* Effect.flip(registration(second, otherAgent.id));
        expect(isProblem(reused)).toBe(false);
        expect(yield* backend.credentials).toHaveLength(1);

        const malformed = yield* Effect.flip(
          backend.store.transaction(
            (tx) =>
              registerCertificate(tx, {
                organisationId,
                userId: otherAgent.id,
                certificate: { ...second, fingerprint: "not-a-digest" },
                scopes: ["api"],
              }),
            organisationId,
          ),
        );
        expect(isProblem(malformed)).toBe(false);
        expect(yield* backend.credentials).toHaveLength(1);
      }),
    ));

  test("an active key with a spent invite is reported as already registered, and nothing is written", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent, otherAgent } = backend.people;
        const organisationId = admin.organisationId;
        const spent = yield* backend.invite(organisationId, agent.id);
        const certificate = yield* certify(agentKey("ed25519"));
        const registration = (userId: string) =>
          backend.store.transaction(
            (tx) =>
              registerCertificate(tx, {
                organisationId,
                userId,
                certificate,
                scopes: ["api"],
                pairingInviteId: spent,
              }),
            organisationId,
          );
        yield* registration(agent.id);
        expectRefusal(yield* Effect.flip(registration(otherAgent.id)), 409, activeDetail);
        expect(yield* backend.credentials).toHaveLength(1);
      }),
    ));

  test("the active-fingerprint conflict ignores revoked rows and fails the transaction that meets an active one", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { admin, agent, otherAgent } = backend.people;
        const organisationId = admin.organisationId;
        const certificate = yield* certify(agentKey("ed25519"));
        const insertOnce = (userId: string) =>
          backend.store.transaction(
            (tx) =>
              Effect.gen(function* () {
                const row = yield* tx.insert({
                  organisationId,
                  userId,
                  fingerprint: certificate.fingerprint,
                  algorithm: certificate.algorithm,
                  certificate: certificate.pem,
                  publicKey: certificate.publicKey,
                  scopes: ["api"],
                  label: null,
                  createdById: null,
                  enrolmentTokenId: null,
                  pairingInviteId: null,
                });
                if (!row) return yield* Effect.fail("active");
                return row;
              }),
            organisationId,
          );
        const created = yield* insertOnce(agent.id);
        expect(created).toMatchObject({ fingerprint: certificate.fingerprint, revokedAt: null });
        expect(yield* Effect.flip(insertOnce(otherAgent.id))).toBe("active");
        yield* backend.store.transaction((tx) => tx.revoke(created.id, admin.id), organisationId);
        expect(yield* insertOnce(otherAgent.id)).toMatchObject({
          userId: otherAgent.id,
          revokedAt: null,
        });
        expect(yield* Effect.flip(insertOnce(agent.id))).toBe("active");
      }),
    ));
}

describe("SQLite agent credential management", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));
});

describe.skipIf(!testDatabase)("PostgreSQL agent credential management", () => {
  cases(async (use) => {
    const fixture = await isolatedDatabase("credential_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          Effect.flatMap(postgresBackend(db, fixture.client), use),
        ).pipe(Effect.provide(databaseLayer(fixture.url))),
      );
    } finally {
      await fixture.drop();
    }
  });
});
