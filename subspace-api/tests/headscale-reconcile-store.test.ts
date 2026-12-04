import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Exit, Redacted, Scope } from "effect";
import { type Coordinator, reconcileHeadscaleWith } from "../src/headscale";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { pairedSubject } from "../src/identity";
import * as postgres from "../src/schema";
import type {
  HeadscalePolicy,
  HeadscaleReconcileStore,
} from "../src/stores/headscale-reconcile/contract";
import { postgresHeadscaleReconcileStore } from "../src/stores/headscale-reconcile/postgres";
import { sqliteHeadscaleReconcileStore } from "../src/stores/headscale-reconcile/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * The managed Headscale reconciliation on a migrated SQLite file and a freshly migrated PostgreSQL
 * database, against a local fake coordinator. Each case works in its own organisation with
 * fictional people, devices and invites; the coordinator records every call it receives.
 */

type PgDb = (typeof Database)["Service"];
type InviteState = { readonly revokedAt: Date | null; readonly headscaleRemovedAt: Date | null };
type Admin = {
  readonly organisation: (row: {
    id: string;
    provider: "pairing";
    externalId: string;
  }) => Effect.Effect<void, unknown>;
  readonly member: (row: MemberSeed) => Effect.Effect<void, unknown>;
  readonly device: (row: DeviceSeed) => Effect.Effect<void, unknown>;
  readonly invite: (row: InviteSeed) => Effect.Effect<void, unknown>;
  readonly state: (id: string) => Effect.Effect<InviteState, unknown>;
};
type Backend = {
  readonly scan: HeadscaleReconcileStore["scan"];
  readonly reconcile: (
    config: Coordinator,
    policy: HeadscalePolicy,
  ) => Effect.Effect<void, unknown>;
  readonly admin: Admin;
  readonly close: () => Promise<void>;
};

type MemberSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role: "admin" | "member";
  readonly active?: boolean;
};
type DeviceSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly pairingInviteId?: string | null;
  readonly revokedAt?: Date | null;
  readonly fingerprint: string;
  readonly algorithm: "EdDSA";
  readonly certificate: string;
  readonly publicKey: string;
  readonly scopes: ("api" | "irc")[];
};
type InviteSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly redeemedAt?: Date | null;
  readonly revokedAt?: Date | null;
  readonly createdById?: string | null;
  readonly issuerAuthority?: "provisioned" | null;
  readonly headscaleCoordinator: string;
  readonly headscaleKeyId: string;
};

const newId = () => randomUUID();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
const policy: HeadscalePolicy = { entraAdminRole: null, workosSignInDisabled: false };
const hour = 3_600_000;
const past = () => new Date(Date.now() - hour);
const future = () => new Date(Date.now() + hour);

let keyCounter = 500_000;
const nextKey = () => String(++keyCounter);

/** A local stand-in for the coordinator's pre-auth key and node endpoints. */
function fakeCoordinator() {
  const nodes = new Map<string, string>();
  const failures = new Map<string, number>();
  const calls: string[] = [];
  let nodeCounter = 100;
  const fake = {
    calls,
    nodes,
    observe: undefined as ((call: string) => Promise<void>) | undefined,
    fail: (call: string, times: number) => failures.set(call, times),
    enrol: (keyId: string) => {
      const id = String(++nodeCounter);
      nodes.set(id, keyId);
      return id;
    },
    stop: () => server.stop(true),
    url: "",
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const path = new URL(request.url).pathname;
      let call: string | undefined;
      if (request.method === "POST" && path === "/api/v1/preauthkey/expire") {
        const { id } = (await request.json()) as { id: string };
        call = `expire:${id}`;
      } else if (request.method === "GET" && path === "/api/v1/node") call = "list";
      else if (request.method === "DELETE" && path.startsWith("/api/v1/node/"))
        call = `delete:${path.slice("/api/v1/node/".length)}`;
      if (!call) return new Response("not found", { status: 404 });
      calls.push(call);
      await fake.observe?.(call);
      const remaining = failures.get(call) ?? 0;
      if (remaining > 0) {
        failures.set(call, remaining - 1);
        return new Response("unavailable", { status: 503 });
      }
      if (call === "list")
        return Response.json({
          nodes: [...nodes].map(([id, keyId]) => ({ id, preAuthKey: { id: keyId } })),
        });
      if (call.startsWith("delete:")) nodes.delete(call.slice("delete:".length));
      return Response.json({});
    },
  });
  fake.url = server.url.origin;
  return fake;
}

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const open = () =>
    Effect.runPromise(openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)));
  const db = await open();
  const admin = sqliteAdmin(await open());
  return {
    scan: sqliteHeadscaleReconcileStore(db).scan,
    reconcile: (config, policy) =>
      reconcileHeadscaleWith(Effect.succeed(sqliteHeadscaleReconcileStore(db)), config, policy),
    admin,
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
}

function sqliteAdmin(db: SqliteDatabase): Admin {
  return {
    organisation: (row) => db.insert(sqlite.organisations).values(row).pipe(Effect.asVoid),
    member: (row) => db.insert(sqlite.users).values(row).pipe(Effect.asVoid),
    device: (row) => db.insert(sqlite.agentCredentials).values(row).pipe(Effect.asVoid),
    invite: (row) => db.insert(sqlite.pairingInvites).values(row).pipe(Effect.asVoid),
    state: (id) =>
      db
        .select({
          revokedAt: sqlite.pairingInvites.revokedAt,
          headscaleRemovedAt: sqlite.pairingInvites.headscaleRemovedAt,
        })
        .from(sqlite.pairingInvites)
        .where(eq(sqlite.pairingInvites.id, id))
        .pipe(Effect.map(([row]) => row!)),
  };
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("headscale_reconcile");
  const reconcileLayer = databaseLayer(database.url, 4);
  const adminLayer = databaseLayer(database.url, 2);
  const withDb = <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) =>
    Effect.flatMap(Database, use).pipe(Effect.provide(adminLayer));
  return {
    scan: (scan) =>
      Effect.flatMap(Database, (db) => postgresHeadscaleReconcileStore(db).scan(scan)).pipe(
        Effect.provide(reconcileLayer),
      ),
    reconcile: (config, policy) =>
      reconcileHeadscaleWith(
        Effect.map(Database, postgresHeadscaleReconcileStore),
        config,
        policy,
      ).pipe(Effect.provide(reconcileLayer)),
    admin: postgresAdmin(withDb),
    close: () => database.drop(),
  };
}

function postgresAdmin(
  withDb: <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) => Effect.Effect<A, unknown>,
): Admin {
  return {
    organisation: (row) =>
      withDb((db) => db.insert(postgres.organisations).values(row)).pipe(Effect.asVoid),
    member: (row) => withDb((db) => db.insert(postgres.users).values(row)).pipe(Effect.asVoid),
    device: (row) =>
      withDb((db) => db.insert(postgres.agentCredentials).values(row)).pipe(Effect.asVoid),
    invite: (row) =>
      withDb((db) => db.insert(postgres.pairingInvites).values(row)).pipe(Effect.asVoid),
    state: (id) =>
      withDb((db) =>
        db
          .select({
            revokedAt: postgres.pairingInvites.revokedAt,
            headscaleRemovedAt: postgres.pairingInvites.headscaleRemovedAt,
          })
          .from(postgres.pairingInvites)
          .where(eq(postgres.pairingInvites.id, id)),
      ).pipe(Effect.map(([row]) => row!)),
  };
}

function cases(open: () => Promise<Backend>) {
  let b: Backend;
  let coordinator: ReturnType<typeof fakeCoordinator>;
  beforeAll(async () => {
    coordinator = fakeCoordinator();
    b = await open();
  });
  afterAll(async () => {
    coordinator.stop();
    await b?.close();
  });

  const config = (organisationId: string, url = coordinator.url): Coordinator => ({
    url,
    key: Redacted.make("synthetic coordinator credential"),
    user: "workstation",
    organisationId,
  });

  const fresh = async () => {
    const id = newId();
    await run(b.admin.organisation({ id, provider: "pairing", externalId: newId() }));
    return id;
  };

  const person = async (
    organisationId: string,
    options: Partial<MemberSeed> = {},
  ): Promise<string> => {
    const id = newId();
    await run(
      b.admin.member({
        id,
        organisationId,
        subject: pairedSubject(id),
        displayName: "Fictional Person",
        role: "member",
        ...options,
      }),
    );
    return id;
  };

  const device = (organisationId: string, userId: string, options: Partial<DeviceSeed> = {}) =>
    run(
      b.admin.device({
        id: newId(),
        organisationId,
        userId,
        fingerprint: sha(newId()),
        algorithm: "EdDSA",
        certificate: `certificate-${newId()}`,
        publicKey: `public-key-${newId()}`,
        scopes: ["api"],
        ...options,
      }),
    );

  const invite = async (
    organisationId: string,
    userId: string,
    options: Partial<InviteSeed> = {},
  ): Promise<InviteSeed> => {
    const id = newId();
    const row: InviteSeed = {
      id,
      organisationId,
      userId,
      tokenHash: sha(id),
      expiresAt: future(),
      headscaleCoordinator: coordinator.url,
      headscaleKeyId: nextKey(),
      ...options,
    };
    await run(b.admin.invite(row));
    return row;
  };

  const pass = (organisationId: string) => run(b.reconcile(config(organisationId), policy));
  const state = (id: string) => run(b.admin.state(id));
  const expires = (key: string) => coordinator.calls.filter((call) => call === `expire:${key}`);
  const untouched = { revokedAt: null, headscaleRemovedAt: null };
  const withdrawn = { revokedAt: expect.any(Date), headscaleRemovedAt: expect.any(Date) };

  test("pending invites that expired, belong to inactive people, or lost their issuer are withdrawn and removed", async () => {
    coordinator.calls.length = 0;
    const organisationId = await fresh();
    const invitee = await person(organisationId);
    const inactive = await person(organisationId, { active: false });
    const issuer = await person(organisationId, { active: false });
    const expired = await invite(organisationId, invitee, { expiresAt: past() });
    const inactiveInvitee = await invite(organisationId, inactive);
    const orphaned = await invite(organisationId, invitee, { createdById: issuer });
    const current = await invite(organisationId, invitee);

    await pass(organisationId);

    expect(await state(expired.id)).toEqual(withdrawn);
    expect(await state(inactiveInvitee.id)).toEqual(withdrawn);
    expect(await state(orphaned.id)).toEqual(withdrawn);
    expect(await state(current.id)).toEqual(untouched);
    expect(expires(expired.headscaleKeyId)).toHaveLength(1);
    expect(expires(current.headscaleKeyId)).toHaveLength(0);
  });

  test("an invite issued by someone else is withdrawn once its invitee signs in with another device", async () => {
    coordinator.calls.length = 0;
    const organisationId = await fresh();
    const issuer = await person(organisationId, { role: "admin" });
    const signedIn = await person(organisationId);
    const newcomer = await person(organisationId);
    await device(organisationId, signedIn);
    const withdrawnInvite = await invite(organisationId, signedIn, {
      createdById: issuer,
      issuerAuthority: "provisioned",
    });
    const pendingInvite = await invite(organisationId, newcomer, {
      createdById: issuer,
      issuerAuthority: "provisioned",
    });

    await pass(organisationId);

    expect(await state(withdrawnInvite.id)).toEqual(withdrawn);
    expect(await state(pendingInvite.id)).toEqual(untouched);
  });

  test("redeemed invites are removed only when their device is revoked", async () => {
    coordinator.calls.length = 0;
    const organisationId = await fresh();
    const userId = await person(organisationId);
    const revokedKey = nextKey();
    const keptKey = nextKey();
    const revokedRedemption = await invite(organisationId, userId, {
      redeemedAt: past(),
      headscaleKeyId: revokedKey,
    });
    await device(organisationId, userId, {
      pairingInviteId: revokedRedemption.id,
      revokedAt: past(),
    });
    const keptRedemption = await invite(organisationId, userId, {
      redeemedAt: past(),
      headscaleKeyId: keptKey,
    });
    await device(organisationId, userId, { pairingInviteId: keptRedemption.id });
    const revokedNode = coordinator.enrol(revokedKey);
    const keptNode = coordinator.enrol(keptKey);

    await pass(organisationId);

    expect(await state(revokedRedemption.id)).toEqual({
      revokedAt: null,
      headscaleRemovedAt: expect.any(Date),
    });
    expect(await state(keptRedemption.id)).toEqual(untouched);
    expect(coordinator.nodes.has(revokedNode)).toBe(false);
    expect(coordinator.nodes.has(keptNode)).toBe(true);
    expect(expires(keptKey)).toHaveLength(0);
  });

  test("other organisations and other coordinators are never touched", async () => {
    coordinator.calls.length = 0;
    const organisationId = await fresh();
    const otherOrganisation = await fresh();
    const userId = await person(organisationId);
    const otherUserId = await person(otherOrganisation);
    const inScope = await invite(organisationId, userId, { expiresAt: past() });
    const foreign = await invite(otherOrganisation, otherUserId, { expiresAt: past() });
    const otherCoordinator = await invite(organisationId, userId, {
      expiresAt: past(),
      headscaleCoordinator: "https://other-coordinator.example.test",
    });

    await pass(organisationId);

    expect(await state(inScope.id)).toEqual(withdrawn);
    expect(await state(foreign.id)).toEqual(untouched);
    expect(await state(otherCoordinator.id)).toEqual(untouched);
    expect(expires(foreign.headscaleKeyId)).toHaveLength(0);
    expect(expires(otherCoordinator.headscaleKeyId)).toHaveLength(0);
  });

  test("a failed removal is retried on a later pass, and the withdrawal stays committed", async () => {
    coordinator.calls.length = 0;
    const organisationId = await fresh();
    const userId = await person(organisationId);
    const expired = await invite(organisationId, userId, { expiresAt: past() });
    const call = `expire:${expired.headscaleKeyId}`;
    coordinator.fail(call, 1);
    let seenAtNetwork: InviteState | undefined;
    coordinator.observe = async (observed) => {
      if (observed === call && !seenAtNetwork) seenAtNetwork = await state(expired.id);
    };
    try {
      await pass(organisationId);
      expect(seenAtNetwork).toEqual({ revokedAt: expect.any(Date), headscaleRemovedAt: null });
      expect(await state(expired.id)).toEqual({
        revokedAt: expect.any(Date),
        headscaleRemovedAt: null,
      });

      await pass(organisationId);
      expect(await state(expired.id)).toEqual(withdrawn);
      expect(expires(expired.headscaleKeyId)).toHaveLength(2);
    } finally {
      coordinator.observe = undefined;
    }
  });

  test.each(["organisationId", "after"] as const)(
    "candidate scopes encode mixed-case %s",
    async (field) => {
      const organisationId = await fresh();
      const userId = await person(organisationId);
      const prefix = newId().slice(0, 24);
      const first = await invite(organisationId, userId, {
        id: `${prefix}a00000000001`,
        expiresAt: past(),
      });
      const cursor = await invite(organisationId, userId, {
        id: `${prefix}a00000000002`,
        expiresAt: past(),
      });
      const last = await invite(organisationId, userId, {
        id: `${prefix}b00000000001`,
        expiresAt: past(),
      });
      const scan = {
        organisationId,
        coordinator: coordinator.url,
        after: cursor.id,
        policy,
      };
      const expected = [{ id: last.id, keyId: last.headscaleKeyId }];

      expect((await run(b.scan({ ...scan, [field]: scan[field].toUpperCase() }))).removals).toEqual(
        expected,
      );
      expect(await state(first.id)).toEqual(untouched);
      expect(await state(cursor.id)).toEqual(untouched);
    },
  );

  test("a batch cursor keeps its place across passes", async () => {
    coordinator.calls.length = 0;
    const organisationId = await fresh();
    const userId = await person(organisationId);
    const rows: InviteSeed[] = [];
    for (let index = 0; index < 26; index++)
      rows.push(await invite(organisationId, userId, { expiresAt: past() }));
    const ordered = rows.toSorted((a, b) => a.id.localeCompare(b.id));
    const reconcile = b.reconcile(config(organisationId), policy);

    await run(reconcile);
    expect(ordered.slice(0, 25).every((row) => expires(row.headscaleKeyId).length === 1)).toBe(
      true,
    );
    expect(expires(ordered[25]!.headscaleKeyId)).toHaveLength(0);

    await run(reconcile);
    expect(expires(ordered[25]!.headscaleKeyId)).toHaveLength(1);
    expect(await state(ordered[25]!.id)).toEqual(withdrawn);
  });
}

describe("SQLite", () => cases(sqliteBackend));
describe.skipIf(!testDatabase)("PostgreSQL", () => cases(postgresBackend));
