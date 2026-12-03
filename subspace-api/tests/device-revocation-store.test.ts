import { agentNameValues } from "../src/db/sqlite-agent-name";
import { Database as SqliteFile } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { type AgentKey, agentKey } from "./certificates";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { signedInAs, type Member } from "../src/identity";
import type { Caller } from "../src/people";
import * as postgres from "../src/schema";
import type { DeviceStore } from "../src/stores/devices/contract";
import { listDevicesWith, revokeDeviceWith } from "../src/stores/devices/policy";
import { deviceStorePostgres } from "../src/stores/devices/postgres";
import { deviceStoreSqlite } from "../src/stores/devices/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

const id = () => crypto.randomUUID();
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const base = Date.parse("2026-11-20T09:00:00.000Z");
const at = (minutes: number) => new Date(base + minutes * 60_000);
const expires = at(7 * 24 * 60);

interface DeviceInput {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly fingerprint: string;
  readonly algorithm: "EdDSA";
  readonly certificate: string;
  readonly publicKey: string;
  readonly scopes: ("api" | "irc")[];
  readonly createdAt: Date;
  readonly pairingInviteId: string | null;
}

interface InviteInput {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly createdById: string;
  readonly createdByCredentialId: string;
  readonly redeemedAt: Date | null;
}

type Step =
  | { readonly kind: "device"; readonly row: DeviceInput }
  | { readonly kind: "invite"; readonly row: InviteInput };

/**
 * A fictional organisation and a second one, with a person's chain of devices: the administrator's
 * device invites `deviceA`, which invites `deviceB`, which invites `deviceC`; `deviceB` also has a
 * pending invite, and `deviceA` one too. Another member and the second organisation hold unrelated
 * devices and invites that no cascade from this chain may reach.
 */
function scenario() {
  const org = id();
  const foreign = id();
  const ids = {
    org,
    foreign,
    admin: id(),
    person: id(),
    other: id(),
    agent: id(),
    foreignAdmin: id(),
    foreignPerson: id(),
    rootDevice: id(),
    deviceA: id(),
    deviceB: id(),
    deviceC: id(),
    otherRoot: id(),
    otherDevice: id(),
    foreignRoot: id(),
    foreignDevice: id(),
    issuedByRoot: id(),
    issuedByA: id(),
    pendingByA: id(),
    pendingByB: id(),
    issuedByB: id(),
    otherInvite: id(),
    pendingByOther: id(),
    rootPendingForOther: id(),
    foreignPending: id(),
    foreignInvite: id(),
  };
  const device = (
    rowId: string,
    organisationId: string,
    userId: string,
    minutes: number,
    pairingInviteId: string | null,
  ): DeviceInput => {
    const key: AgentKey = agentKey();
    return {
      id: rowId,
      organisationId,
      userId,
      fingerprint: key.fingerprint,
      algorithm: "EdDSA",
      certificate: key.certificate,
      publicKey: key.publicKey.export({ type: "spki", format: "pem" }).toString(),
      scopes: ["api", "irc"],
      createdAt: at(minutes),
      pairingInviteId,
    };
  };
  const invite = (
    rowId: string,
    organisationId: string,
    userId: string,
    createdById: string,
    createdByCredentialId: string,
    redeemed: boolean,
  ): InviteInput => ({
    id: rowId,
    organisationId,
    userId,
    tokenHash: digest(crypto.randomUUID()),
    expiresAt: expires,
    createdById,
    createdByCredentialId,
    redeemedAt: redeemed ? at(0) : null,
  });
  const steps: Step[] = [
    { kind: "device", row: device(ids.rootDevice, org, ids.admin, 0, null) },
    {
      kind: "invite",
      row: invite(ids.issuedByRoot, org, ids.person, ids.admin, ids.rootDevice, true),
    },
    { kind: "device", row: device(ids.deviceA, org, ids.person, 1, ids.issuedByRoot) },
    { kind: "invite", row: invite(ids.issuedByA, org, ids.person, ids.person, ids.deviceA, true) },
    { kind: "device", row: device(ids.deviceB, org, ids.person, 2, ids.issuedByA) },
    {
      kind: "invite",
      row: invite(ids.pendingByB, org, ids.person, ids.person, ids.deviceB, false),
    },
    {
      kind: "invite",
      row: invite(ids.pendingByA, org, ids.person, ids.person, ids.deviceA, false),
    },
    { kind: "invite", row: invite(ids.issuedByB, org, ids.person, ids.person, ids.deviceB, true) },
    { kind: "device", row: device(ids.deviceC, org, ids.person, 3, ids.issuedByB) },
    { kind: "device", row: device(ids.otherRoot, org, ids.other, 4, null) },
    {
      kind: "invite",
      row: invite(ids.otherInvite, org, ids.other, ids.other, ids.otherRoot, true),
    },
    { kind: "device", row: device(ids.otherDevice, org, ids.other, 5, ids.otherInvite) },
    {
      kind: "invite",
      row: invite(ids.pendingByOther, org, ids.other, ids.other, ids.otherRoot, false),
    },
    {
      kind: "invite",
      row: invite(ids.rootPendingForOther, org, ids.other, ids.admin, ids.rootDevice, false),
    },
    { kind: "device", row: device(ids.foreignRoot, foreign, ids.foreignAdmin, 6, null) },
    {
      kind: "invite",
      row: invite(
        ids.foreignPending,
        foreign,
        ids.foreignPerson,
        ids.foreignAdmin,
        ids.foreignRoot,
        false,
      ),
    },
    {
      kind: "invite",
      row: invite(
        ids.foreignInvite,
        foreign,
        ids.foreignPerson,
        ids.foreignAdmin,
        ids.foreignRoot,
        true,
      ),
    },
    {
      kind: "device",
      row: device(ids.foreignDevice, foreign, ids.foreignPerson, 7, ids.foreignInvite),
    },
  ];
  const users = [
    {
      id: ids.admin,
      organisationId: org,
      subject: "example-admin",
      displayName: "Example Admin",
      role: "admin" as const,
    },
    {
      id: ids.person,
      organisationId: org,
      subject: "example-person",
      displayName: "Example Person",
    },
    { id: ids.other, organisationId: org, subject: "example-other", displayName: "Example Other" },
    {
      id: ids.agent,
      organisationId: org,
      subject: "example-captain",
      ...agentNameValues({ name: "Example Captain" }),
      agentRank: "captain" as const,
      agentFleet: "example",
      agentModel: "example-model",
      agentIrcNick: "ExampleCaptain",
      username: "ExampleCaptain",
      registeredById: ids.admin,
    },
    {
      id: ids.foreignAdmin,
      organisationId: foreign,
      subject: "example-foreign-admin",
      displayName: "Foreign Admin",
      role: "admin" as const,
    },
    {
      id: ids.foreignPerson,
      organisationId: foreign,
      subject: "example-foreign-person",
      displayName: "Foreign Person",
    },
  ];
  const organisations = [
    { id: org, provider: "dev" as const, externalId: org },
    { id: foreign, provider: "dev" as const, externalId: foreign },
  ];
  return { ids, organisations, users, steps };
}

type Ids = ReturnType<typeof scenario>["ids"];

interface DeviceState {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly revokedAt: Date | null;
  readonly revokedById: string | null;
}

interface InviteState {
  readonly id: string;
  readonly organisationId: string;
  readonly createdByCredentialId: string | null;
  readonly revokedAt: Date | null;
  readonly redeemedAt: Date | null;
}

interface AuditState {
  readonly action: string;
  readonly organisationId: string;
  readonly entityId: string | null;
  readonly actorId: string | null;
  readonly changes: Record<string, unknown>;
}

interface Backend {
  readonly store: DeviceStore;
  readonly ids: Ids;
  readonly member: (memberId: string) => Member;
  readonly devices: () => Effect.Effect<readonly DeviceState[], unknown>;
  readonly invites: () => Effect.Effect<readonly InviteState[], unknown>;
  readonly audits: () => Effect.Effect<readonly AuditState[], unknown>;
  readonly setRevoked: (
    credentialId: string,
    revokedAt: Date | null,
    revokedById: string | null,
  ) => Effect.Effect<void, unknown>;
  readonly setRole: (userId: string, role: "admin" | "member") => Effect.Effect<void, unknown>;
  readonly setActive: (userId: string, active: boolean) => Effect.Effect<void, unknown>;
  readonly failAudit: (action: string) => Effect.Effect<void, unknown>;
  readonly restoreAudit: (action: string) => Effect.Effect<void, unknown>;
  readonly foreignKeyViolations?: () => Effect.Effect<number, unknown>;
}

const deviceState = (row: {
  id: string;
  organisationId: string;
  userId: string;
  revokedAt: Date | null;
  revokedById: string | null;
}): DeviceState => ({
  id: row.id,
  organisationId: row.organisationId,
  userId: row.userId,
  revokedAt: row.revokedAt,
  revokedById: row.revokedById,
});

const inviteState = (row: {
  id: string;
  organisationId: string;
  createdByCredentialId: string | null;
  revokedAt: Date | null;
  redeemedAt: Date | null;
}): InviteState => ({
  id: row.id,
  organisationId: row.organisationId,
  createdByCredentialId: row.createdByCredentialId,
  revokedAt: row.revokedAt,
  redeemedAt: row.redeemedAt,
});

const auditState = (row: {
  action: string;
  organisationId: string;
  entityId: string | null;
  actorId: string | null;
  changes: Record<string, unknown>;
}): AuditState => ({
  action: row.action,
  organisationId: row.organisationId,
  entityId: row.entityId,
  actorId: row.actorId,
  changes: row.changes,
});

function sqliteBackend(db: SqliteDatabase): Effect.Effect<Backend, unknown> {
  return Effect.gen(function* () {
    const data = scenario();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const members = yield* db.insert(sqlite.users).values(data.users).returning();
    for (const step of data.steps)
      yield* step.kind === "device"
        ? db.insert(sqlite.agentCredentials).values(step.row)
        : db.insert(sqlite.pairingInvites).values(step.row);
    return {
      store: deviceStoreSqlite(db),
      ids: data.ids,
      member: (memberId) => members.find((member) => member.id === memberId)!,
      devices: () =>
        Effect.map(db.select().from(sqlite.agentCredentials), (rows) => rows.map(deviceState)),
      invites: () =>
        Effect.map(db.select().from(sqlite.pairingInvites), (rows) => rows.map(inviteState)),
      audits: () => Effect.map(db.select().from(sqlite.auditLogs), (rows) => rows.map(auditState)),
      setRevoked: (credentialId, revokedAt, revokedById) =>
        db
          .update(sqlite.agentCredentials)
          .set({ revokedAt, revokedById })
          .where(eq(sqlite.agentCredentials.id, credentialId))
          .pipe(Effect.asVoid),
      setRole: (userId, role) =>
        db
          .update(sqlite.users)
          .set({ role })
          .where(eq(sqlite.users.id, userId))
          .pipe(Effect.asVoid),
      setActive: (userId, active) =>
        db
          .update(sqlite.users)
          .set({ active })
          .where(eq(sqlite.users.id, userId))
          .pipe(Effect.asVoid),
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
    for (const step of data.steps)
      yield* step.kind === "device"
        ? db.insert(postgres.agentCredentials).values(step.row)
        : db.insert(postgres.pairingInvites).values(step.row);
    return {
      store: deviceStorePostgres(db),
      ids: data.ids,
      member: (memberId) => members.find((member) => member.id === memberId)!,
      devices: () =>
        Effect.map(db.select().from(postgres.agentCredentials), (rows) => rows.map(deviceState)),
      invites: () =>
        Effect.map(db.select().from(postgres.pairingInvites), (rows) => rows.map(inviteState)),
      audits: () =>
        Effect.map(db.select().from(postgres.auditLogs), (rows) => rows.map(auditState)),
      setRevoked: (credentialId, revokedAt, revokedById) =>
        db
          .update(postgres.agentCredentials)
          .set({ revokedAt, revokedById })
          .where(eq(postgres.agentCredentials.id, credentialId))
          .pipe(Effect.asVoid),
      setRole: (userId, role) =>
        db
          .update(postgres.users)
          .set({ role })
          .where(eq(postgres.users.id, userId))
          .pipe(Effect.asVoid),
      setActive: (userId, active) =>
        db
          .update(postgres.users)
          .set({ active })
          .where(eq(postgres.users.id, userId))
          .pipe(Effect.asVoid),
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
  const fixture = await isolatedDatabase("device-revocation");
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

/** A caller signed in as a member, optionally by one of their devices, as a request would be. */
const signIn = (member: Member, deviceId?: string): Caller => ({
  ...signedInAs(member, "provisioned"),
  tokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  ...(deviceId ? { keyCredential: { id: deviceId, scopes: ["api" as const] } } : {}),
});

const list = (backend: Backend, caller: Caller, memberId: string | null) =>
  listDevicesWith(backend.store, caller, memberId);

const revoke = (backend: Backend, caller: Caller, memberId: string | null, credentialId: string) =>
  revokeDeviceWith(backend.store, caller, memberId, credentialId);

const refusal = (error: unknown, status: number, detail: string) =>
  expect(error).toMatchObject({ status, detail });

const sorted = (values: readonly string[]) => [...values].sort();
const revokedIds = <T extends { id: string; revokedAt: Date | null }>(rows: readonly T[]) =>
  sorted(rows.filter((row) => row.revokedAt).map((row) => row.id));
const byId = <T extends { id: string }>(rows: readonly T[], rowId: string) =>
  rows.find((row) => row.id === rowId);
const pick = <T extends { id: string }>(rows: readonly T[], ids: readonly string[]) =>
  rows.filter((row) => ids.includes(row.id));
const revocationActions = ["deviceCredentialRevoked", "pairingInviteRevoked"];

type Run = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

function cases(run: Run) {
  test("lists a person's devices, revoked ones included, newest first, with who issued each invite", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const admin = signIn(member(ids.admin));
        const records = yield* list(backend, admin, ids.person);
        expect(records.map((record) => record.device.id)).toEqual([
          ids.deviceC,
          ids.deviceB,
          ids.deviceA,
        ]);
        expect(records[0]).toMatchObject({
          invitedByUserId: ids.person,
          invitedByDeviceId: ids.deviceB,
        });
        expect(records[2]).toMatchObject({
          invitedByUserId: ids.admin,
          invitedByDeviceId: ids.rootDevice,
        });
        const upper = yield* list(backend, admin, ids.person.toUpperCase());
        expect(upper.map((record) => record.device.id)).toEqual(
          records.map((record) => record.device.id),
        );
        const own = yield* list(backend, signIn(member(ids.person), ids.deviceA), null);
        expect(own).toHaveLength(3);
      }),
    ));

  test("refuses listings beyond the caller's reach: other members, other organisations and agents", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const refused = (error: unknown, status: number) => expect(error).toMatchObject({ status });
        refused(yield* Effect.flip(list(backend, signIn(member(ids.other)), ids.person)), 403);
        refused(
          yield* Effect.flip(list(backend, signIn(member(ids.admin)), ids.foreignPerson)),
          404,
        );
        refused(
          yield* Effect.flip(list(backend, signIn(member(ids.foreignAdmin)), ids.person)),
          404,
        );
        refused(yield* Effect.flip(list(backend, signIn(member(ids.admin)), ids.agent)), 404);
        refused(yield* Effect.flip(list(backend, signIn(member(ids.agent)), null)), 403);
      }),
    ));

  test("revokes a device's cascade through the devices it paired and the invites it left pending", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const admin = signIn(member(ids.admin));
        const result = yield* revoke(backend, admin, ids.person, ids.deviceA);
        expect(result.device).toMatchObject({ id: ids.deviceA, revokedById: ids.admin });
        expect(result.device.revokedAt).toEqual(expect.any(Date));

        const devices = yield* backend.devices();
        expect(revokedIds(devices)).toEqual(sorted([ids.deviceA, ids.deviceB, ids.deviceC]));
        for (const revoked of [ids.deviceA, ids.deviceB, ids.deviceC])
          expect(byId(devices, revoked)?.revokedById).toBe(ids.admin);

        const invites = yield* backend.invites();
        expect(revokedIds(invites)).toEqual(sorted([ids.pendingByA, ids.pendingByB]));
        expect(byId(invites, ids.issuedByB)?.revokedAt).toBeNull();

        const stamp = new Set(
          [
            ...pick(devices, [ids.deviceA, ids.deviceB, ids.deviceC]),
            ...pick(invites, [ids.pendingByA, ids.pendingByB]),
          ].map((row) => row.revokedAt?.getTime()),
        );
        expect(stamp.size).toBe(1);

        const audits = yield* backend.audits();
        const deviceAudits = audits.filter((audit) => audit.action === "deviceCredentialRevoked");
        expect(sorted(deviceAudits.map((audit) => audit.entityId!))).toEqual(
          sorted([ids.deviceA, ids.deviceB, ids.deviceC]),
        );
        expect(deviceAudits.every((audit) => audit.actorId === ids.admin)).toBe(true);
        expect(deviceAudits.find((audit) => audit.entityId === ids.deviceA)?.changes).toMatchObject(
          {
            memberId: ids.person,
            cascade: { devices: 2, invites: 2 },
          },
        );
        expect(deviceAudits.find((audit) => audit.entityId === ids.deviceB)?.changes).toMatchObject(
          {
            memberId: ids.person,
            issuingDeviceId: ids.deviceA,
          },
        );
        expect(deviceAudits.find((audit) => audit.entityId === ids.deviceC)?.changes).toMatchObject(
          {
            issuingDeviceId: ids.deviceB,
          },
        );
        const inviteAudits = audits.filter((audit) => audit.action === "pairingInviteRevoked");
        expect(sorted(inviteAudits.map((audit) => audit.entityId!))).toEqual(
          sorted([ids.pendingByA, ids.pendingByB]),
        );
        expect(
          inviteAudits.find((audit) => audit.entityId === ids.pendingByB)?.changes,
        ).toMatchObject({
          issuingDeviceId: ids.deviceB,
        });
      }),
    ));

  test("leaves unrelated members' and organisations' devices and invites as they were", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const unrelatedDevices = [
          ids.rootDevice,
          ids.otherRoot,
          ids.otherDevice,
          ids.foreignRoot,
          ids.foreignDevice,
        ];
        const unrelatedInvites = [
          ids.issuedByRoot,
          ids.otherInvite,
          ids.pendingByOther,
          ids.rootPendingForOther,
          ids.foreignPending,
          ids.foreignInvite,
        ];
        const devicesBefore = pick(yield* backend.devices(), unrelatedDevices);
        const invitesBefore = pick(yield* backend.invites(), unrelatedInvites);
        yield* revoke(backend, signIn(member(ids.admin)), ids.person, ids.deviceA);
        expect(pick(yield* backend.devices(), unrelatedDevices)).toEqual(devicesBefore);
        expect(pick(yield* backend.invites(), unrelatedInvites)).toEqual(invitesBefore);
      }),
    ));

  test("walks through a device revoked earlier: completes what it issued and leaves it as it was", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const earlier = at(-60);
        yield* backend.setRevoked(ids.deviceB, earlier, ids.person);

        yield* revoke(backend, signIn(member(ids.admin)), ids.person, ids.deviceA);

        const devices = yield* backend.devices();
        expect(byId(devices, ids.deviceB)).toMatchObject({
          revokedAt: earlier,
          revokedById: ids.person,
        });
        expect(byId(devices, ids.deviceC)).toMatchObject({ revokedById: ids.admin });
        expect(byId(devices, ids.deviceC)?.revokedAt).toEqual(expect.any(Date));
        expect(byId(yield* backend.invites(), ids.pendingByB)?.revokedAt).toEqual(expect.any(Date));

        const audits = yield* backend.audits();
        expect(
          audits.filter(
            (audit) => audit.action === "deviceCredentialRevoked" && audit.entityId === ids.deviceB,
          ),
        ).toHaveLength(0);
        expect(audits.find((audit) => audit.entityId === ids.deviceA)?.changes).toMatchObject({
          cascade: { devices: 1, invites: 2 },
        });
      }),
    ));

  test("a repeat revocation returns the device unchanged and audits nothing new", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const admin = signIn(member(ids.admin));
        const first = yield* revoke(backend, admin, ids.person, ids.deviceA);
        const devicesBefore = yield* backend.devices();
        const invitesBefore = yield* backend.invites();
        const auditsBefore = yield* backend.audits();

        const again = yield* revoke(backend, admin, ids.person, ids.deviceA);
        expect(again.device.revokedAt?.getTime()).toBe(first.device.revokedAt?.getTime());
        expect(again.device.revokedById).toBe(ids.admin);
        const inner = yield* revoke(backend, admin, ids.person, ids.deviceB);
        expect(inner.device.revokedById).toBe(ids.admin);

        expect(yield* backend.devices()).toEqual(devicesBefore);
        expect(yield* backend.invites()).toEqual(invitesBefore);
        expect(yield* backend.audits()).toHaveLength(auditsBefore.length);
        const listed = yield* list(backend, admin, ids.person);
        expect(listed.filter((record) => record.device.revokedAt)).toHaveLength(3);
      }),
    ));

  test("rechecks the caller under the lock: a revoked signing device, a demotion and a deactivation are refused", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const devicesBefore = yield* backend.devices();
        yield* backend.setRevoked(ids.rootDevice, at(30), null);
        const signedByRoot = signIn(member(ids.admin), ids.rootDevice);
        refusal(
          yield* Effect.flip(revoke(backend, signedByRoot, ids.person, ids.deviceA)),
          403,
          "The key credential that signed this request was revoked.",
        );
        yield* backend.setRevoked(ids.rootDevice, null, null);

        const admin = signIn(member(ids.admin));
        yield* backend.setRole(ids.admin, "member");
        refusal(
          yield* Effect.flip(revoke(backend, admin, ids.person, ids.deviceA)),
          403,
          "Another member's devices and accounts are managed by an administrator.",
        );
        yield* backend.setRole(ids.admin, "admin");

        yield* backend.setActive(ids.admin, false);
        refusal(
          yield* Effect.flip(revoke(backend, admin, ids.person, ids.deviceA)),
          403,
          "An active organisation membership is required.",
        );
        yield* backend.setActive(ids.admin, true);

        const after = yield* backend.devices();
        expect(revokedIds(after)).toEqual(revokedIds(devicesBefore));
        expect(byId(after, ids.deviceA)?.revokedAt).toBeNull();
      }),
    ));

  test("refuses other members, other organisations' members, agents and devices of others, changing nothing", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const before = yield* backend.devices();
        const memberOnly = "Another member's devices and accounts are managed by an administrator.";
        const unknownMember = "Member was not found. Use a person's userId from the users list.";
        const unknownDevice = "Device was not found. Use an ID from the member's devices.";
        refusal(
          yield* Effect.flip(revoke(backend, signIn(member(ids.other)), ids.person, ids.deviceA)),
          403,
          memberOnly,
        );
        refusal(
          yield* Effect.flip(
            revoke(backend, signIn(member(ids.person), ids.deviceA), ids.person, ids.deviceA),
          ),
          403,
          memberOnly,
        );
        refusal(
          yield* Effect.flip(
            revoke(backend, signIn(member(ids.foreignAdmin)), ids.person, ids.deviceA),
          ),
          404,
          unknownMember,
        );
        refusal(
          yield* Effect.flip(
            revoke(backend, signIn(member(ids.admin)), ids.foreignPerson, ids.foreignDevice),
          ),
          404,
          unknownMember,
        );
        refusal(
          yield* Effect.flip(revoke(backend, signIn(member(ids.admin)), null, ids.deviceA)),
          404,
          unknownDevice,
        );
        refusal(
          yield* Effect.flip(revoke(backend, signIn(member(ids.admin)), ids.other, ids.deviceA)),
          404,
          unknownDevice,
        );
        refusal(
          yield* Effect.flip(revoke(backend, signIn(member(ids.agent)), null, ids.deviceA)),
          403,
          "An agent has no devices or linked accounts: its key credentials are under its credentials routes.",
        );
        expect(yield* backend.devices()).toEqual(before);
        const revocations = (yield* backend.audits()).filter((audit) =>
          revocationActions.includes(audit.action),
        );
        expect(revocations).toHaveLength(0);
      }),
    ));

  test("accepts route IDs in any case, as the PostgreSQL route does", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const result = yield* revoke(
          backend,
          signIn(member(ids.admin)),
          ids.person.toUpperCase(),
          ids.deviceA.toUpperCase(),
        );
        expect(result.device.id).toBe(ids.deviceA);
        expect(revokedIds(yield* backend.devices())).toEqual(
          sorted([ids.deviceA, ids.deviceB, ids.deviceC]),
        );
      }),
    ));

  test("rolls every change back when an audit write fails, then a retry succeeds", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        const admin = signIn(member(ids.admin));
        const devicesBefore = yield* backend.devices();
        const invitesBefore = yield* backend.invites();
        for (const action of revocationActions) {
          yield* backend.failAudit(action);
          const failure = yield* Effect.flip(revoke(backend, admin, ids.person, ids.deviceA));
          expect(failure).not.toHaveProperty("status");
          yield* backend.restoreAudit(action);
          expect(yield* backend.devices()).toEqual(devicesBefore);
          expect(yield* backend.invites()).toEqual(invitesBefore);
          expect(
            (yield* backend.audits()).filter((audit) => revocationActions.includes(audit.action)),
          ).toHaveLength(0);
        }
        yield* revoke(backend, admin, ids.person, ids.deviceA);
        expect(revokedIds(yield* backend.devices())).toEqual(
          sorted([ids.deviceA, ids.deviceB, ids.deviceC]),
        );
      }),
    ));

  test("reference checks: each revocation audit names a row of its organisation that was revoked once", () =>
    run((backend) =>
      Effect.gen(function* () {
        const { ids, member } = backend;
        yield* revoke(backend, signIn(member(ids.admin)), ids.person, ids.deviceA);
        const devices = yield* backend.devices();
        const invites = yield* backend.invites();
        const audits = yield* backend.audits();
        const deviceAudits = audits.filter((audit) => audit.action === "deviceCredentialRevoked");
        const inviteAudits = audits.filter((audit) => audit.action === "pairingInviteRevoked");

        expect(sorted(deviceAudits.map((audit) => audit.entityId!))).toEqual(revokedIds(devices));
        expect(sorted(inviteAudits.map((audit) => audit.entityId!))).toEqual(revokedIds(invites));
        for (const audit of deviceAudits) {
          expect(byId(devices, audit.entityId!)).toMatchObject({ organisationId: ids.org });
          const issuer = audit.changes.issuingDeviceId;
          if (typeof issuer === "string")
            expect(byId(devices, issuer)).toMatchObject({
              organisationId: ids.org,
              revokedAt: expect.any(Date),
            });
        }
        for (const audit of inviteAudits) {
          const row = byId(invites, audit.entityId!);
          expect(row).toMatchObject({ organisationId: ids.org, revokedAt: expect.any(Date) });
          expect(audit.changes.issuingDeviceId).toBe(row?.createdByCredentialId ?? null);
        }
        if (backend.foreignKeyViolations) expect(yield* backend.foreignKeyViolations()).toBe(0);
      }),
    ));
}

describe("SQLite device revocation store", () => {
  cases((use) => withSqlite((db) => Effect.flatMap(sqliteBackend(db), use)));

  test("a withdrawal holding the write lock cannot be bypassed by an already verified request", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const backend = yield* sqliteBackend(db);
        const { ids, member } = backend;
        const caller = signIn(member(ids.admin), ids.rootDevice);
        const request = () => revoke(backend, caller, ids.person, ids.deviceA);
        const writer = new SqliteFile(path);
        try {
          writer.run("BEGIN IMMEDIATE");
          writer.run("UPDATE agent_credentials SET revoked_at = ? WHERE id = ?", [
            at(60).getTime(),
            ids.rootDevice,
          ]);
          yield* db.$client`PRAGMA busy_timeout = 10`;
          expect(yield* Effect.flip(request())).toMatchObject({ _tag: "SqlError" });
          writer.run("COMMIT");
        } finally {
          writer.close();
        }
        refusal(
          yield* Effect.flip(request()),
          403,
          "The key credential that signed this request was revoked.",
        );
        expect(revokedIds(yield* backend.devices())).toEqual([ids.rootDevice]);
        expect(yield* backend.audits()).toEqual([]);
      }),
    ));
});

describe.skipIf(!testDatabase)("PostgreSQL device revocation store", () => {
  cases((use) => withPostgres((db, client) => Effect.flatMap(postgresBackend(db, client), use)));
});
