import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Exit, Fiber, Redacted, Scope } from "effect";
import { type Coordinator } from "../src/headscale";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member, pairedSubject, signedInAs } from "../src/identity";
import { pairingInvitePrefix } from "../src/pairing-invites";
import * as postgres from "../src/schema";
import type { InviteRouteStore } from "../src/stores/invite-routes/contract";
import { inviteRouteStorePostgres } from "../src/stores/invite-routes/postgres";
import {
  cancelOwnPairingInviteWith,
  issueOwnPairingInviteWith,
  issuePairingInviteWith,
  listPendingInvitesWith,
  ownPairingInviteWith,
  revokeInviteWith,
} from "../src/stores/invite-routes/policy";
import { inviteRouteStoreSqlite } from "../src/stores/invite-routes/sqlite";
import { isolatedDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * The invite routes' transactions on a migrated SQLite file and a freshly migrated PostgreSQL
 * database. Each case seeds its own organisation, with fictional people and devices, and reaches
 * the Headscale coordinator only through a local server of its own.
 */

type PgDb = (typeof Database)["Service"];
type Provider = "pairing" | "workos" | "entra";
type UserSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role: "admin" | "member";
  readonly active?: boolean;
  readonly username: string;
};
type InviteSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly createdById: string | null;
  readonly createdByCredentialId?: string | null;
  readonly expiresAt?: Date;
  readonly redeemedAt?: Date | null;
  readonly revokedAt?: Date | null;
};
type DeviceSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly revokedAt?: Date | null;
  readonly pairingInviteId?: string | null;
  readonly label?: string | null;
};
type InviteRecord = {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
  readonly headscaleKeyId: string | null;
  readonly headscaleCoordinator: string | null;
  readonly headscaleOperator: boolean;
};
type Seed = {
  readonly organisation: (row: {
    id: string;
    provider: Provider;
    externalId: string;
  }) => Promise<void>;
  readonly addUser: (row: UserSeed) => Promise<void>;
  readonly addDevice: (row: DeviceSeed) => Promise<void>;
  readonly addInvite: (row: InviteSeed) => Promise<void>;
  readonly setRole: (id: string, role: "admin" | "member") => Promise<void>;
  readonly userRow: (id: string) => Promise<Member>;
  readonly users: (organisationId: string) => Promise<readonly Member[]>;
  readonly invites: (organisationId: string) => Promise<readonly InviteRecord[]>;
  readonly audit: (
    organisationId: string,
  ) => Promise<readonly { readonly action: string; readonly summary: string }[]>;
};
type Harness = {
  readonly store: <A>(use: (store: InviteRouteStore) => Effect.Effect<A, unknown>) => Promise<A>;
  readonly seed: Seed;
  readonly close: () => Promise<void>;
};

const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const policy = {
  audience: "https://subspace.example.internal",
  reservedUsernames: new Set<string>(),
  workosSignInDisabled: false,
  entraAdminRole: null,
};
const expiresInAnHour = () => new Date(Date.now() + 3_600_000);

async function sqliteHarness(): Promise<Harness> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const db: SqliteDatabase = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return {
    store: (use) => run(use(inviteRouteStoreSqlite(db))),
    seed: {
      organisation: (row) => run(db.insert(sqlite.organisations).values(row)).then(() => undefined),
      addUser: (row) =>
        run(db.insert(sqlite.users).values({ ...row, tokenRole: null, email: null })).then(
          () => undefined,
        ),
      addDevice: (row) =>
        run(
          db.insert(sqlite.agentCredentials).values({
            fingerprint: sha(row.id),
            algorithm: "EdDSA",
            certificate: "certificate",
            publicKey: "public-key",
            scopes: ["api"],
            ...row,
          }),
        ).then(() => undefined),
      addInvite: (row) =>
        run(
          db.insert(sqlite.pairingInvites).values({
            tokenHash: sha(row.id),
            expiresAt: expiresInAnHour(),
            ...row,
          }),
        ).then(() => undefined),
      setRole: (id, role) =>
        run(db.update(sqlite.users).set({ role }).where(eq(sqlite.users.id, id))).then(
          () => undefined,
        ),
      userRow: (id) =>
        run(db.select().from(sqlite.users).where(eq(sqlite.users.id, id))).then(([row]) => row!),
      users: (organisationId) =>
        run(db.select().from(sqlite.users).where(eq(sqlite.users.organisationId, organisationId))),
      invites: (organisationId) =>
        run(
          db
            .select()
            .from(sqlite.pairingInvites)
            .where(eq(sqlite.pairingInvites.organisationId, organisationId)),
        ),
      audit: (organisationId) =>
        run(
          db
            .select()
            .from(sqlite.auditLogs)
            .where(eq(sqlite.auditLogs.organisationId, organisationId)),
        ),
    },
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
}

async function postgresHarness(url: string): Promise<Harness> {
  const layer = databaseLayer(url, 4);
  const withDb = <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) =>
    run(Effect.flatMap(Database, use).pipe(Effect.provide(layer)));
  return {
    store: (use) => withDb((db) => use(inviteRouteStorePostgres(db))),
    seed: {
      organisation: (row) =>
        withDb((db) => db.insert(postgres.organisations).values(row)).then(() => undefined),
      addUser: (row) =>
        withDb((db) =>
          db.insert(postgres.users).values({ ...row, tokenRole: null, email: null }),
        ).then(() => undefined),
      addDevice: (row) =>
        withDb((db) =>
          db.insert(postgres.agentCredentials).values({
            fingerprint: sha(row.id),
            algorithm: "EdDSA",
            certificate: "certificate",
            publicKey: "public-key",
            scopes: ["api"],
            ...row,
          }),
        ).then(() => undefined),
      addInvite: (row) =>
        withDb((db) =>
          db.insert(postgres.pairingInvites).values({
            tokenHash: sha(row.id),
            expiresAt: expiresInAnHour(),
            ...row,
          }),
        ).then(() => undefined),
      setRole: (id, role) =>
        withDb((db) =>
          db.update(postgres.users).set({ role }).where(eq(postgres.users.id, id)),
        ).then(() => undefined),
      userRow: (id) =>
        withDb((db) => db.select().from(postgres.users).where(eq(postgres.users.id, id))).then(
          ([row]) => row!,
        ),
      users: (organisationId) =>
        withDb((db) =>
          db.select().from(postgres.users).where(eq(postgres.users.organisationId, organisationId)),
        ),
      invites: (organisationId) =>
        withDb((db) =>
          db
            .select()
            .from(postgres.pairingInvites)
            .where(eq(postgres.pairingInvites.organisationId, organisationId)),
        ),
      audit: (organisationId) =>
        withDb((db) =>
          db
            .select()
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.organisationId, organisationId)),
        ),
    },
    close: async () => {},
  };
}

/** A fictional Headscale coordinator on loopback, which issues the enrolment key it is asked for. */
function fakeCoordinator() {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname === "/api/v1/user")
        return Response.json({ users: [{ name: "workstation", id: "1" }] });
      if (pathname === "/api/v1/preauthkey")
        return Response.json({ preAuthKey: { id: "7", key: "abcdefghijklmnop" } });
      return new Response("not found", { status: 404 });
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

/** A coordinator that refuses every request, as a managed network is while it is down. */
const unreachable = "http://127.0.0.1:9";

/**
 * A fictional Headscale coordinator on loopback. It records each request, announces the first one
 * on `arrived`, and answers none until `hold` resolves; its answers are those of a managed
 * enrolment, with the key 7 and an expiry it never sees, as the expire request shows.
 */
function recordingCoordinator(hold: Promise<void> = Promise.resolve()) {
  const requests: { readonly method: string; readonly path: string; readonly body: unknown }[] = [];
  let arrive: () => void = () => {};
  const arrived = new Promise<void>((resolve) => {
    arrive = resolve;
  });
  let keys = 7;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const body =
        request.method === "POST" ? await request.json().catch(() => undefined) : undefined;
      requests.push({ method: request.method, path: pathname, body });
      arrive();
      await hold;
      if (pathname === "/api/v1/user")
        return Response.json({ users: [{ name: "workstation", id: "1" }] });
      if (pathname === "/api/v1/preauthkey")
        return Response.json({
          preAuthKey: { id: String(keys++), key: "abcdefghijklmnop" },
        });
      if (pathname === "/api/v1/preauthkey/expire") return Response.json({});
      if (pathname === "/api/v1/node") return Response.json({ nodes: [] });
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    arrived,
    stop: () => server.stop(true),
  };
}

/** A one-shot latch: `opened` resolves once `open` has been called. */
function gate() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

const delay = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/** The body of the one request a coordinator received that expires a key, if any. */
const expiredKey = (coordinator: ReturnType<typeof recordingCoordinator>) =>
  coordinator.requests.find((request) => request.path === "/api/v1/preauthkey/expire")?.body;

/** The number of keys a coordinator minted and the number it was asked to expire. */
const keyCounts = (coordinator: ReturnType<typeof recordingCoordinator>) => {
  const paths = coordinator.requests.map((request) => request.path);
  return {
    minted: paths.filter((path) => path === "/api/v1/preauthkey").length,
    expired: paths.filter((path) => path === "/api/v1/preauthkey/expire").length,
  };
};

const managed = (url: string, organisationId: string) => ({
  ...policy,
  headscale: {
    url,
    key: Redacted.make("example coordinator credential"),
    user: "workstation",
    organisationId,
  } satisfies Coordinator,
});

const newPerson = (
  displayName: string,
  extra: { requestId?: string; headscaleCoordinator?: string } = {},
) => ({ displayName, role: "member" as const, ...extra });

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !process.env.TEST_DATABASE_URL)(
    `invite routes on ${engine}`,
    () => {
      let harness: Harness;
      let fixture: Awaited<ReturnType<typeof isolatedDatabase>> | undefined;

      beforeAll(async () => {
        if (engine === "sqlite") {
          harness = await sqliteHarness();
        } else {
          fixture = await isolatedDatabase("invite_routes");
          harness = await postgresHarness(fixture.url);
        }
      });

      afterAll(async () => {
        await harness?.close();
        await fixture?.drop();
      });

      /** A signed-in caller as the request path builds it, from the member's row. */
      const signIn = async (id: string) => ({
        ...signedInAs(await harness.seed.userRow(id), "provisioned"),
        tokenExpiresAt: 0,
      });

      /** A fresh organisation with an administrator, and their signed-in caller. */
      const organisation = async () => {
        const organisationId = randomUUID();
        const adminId = randomUUID();
        await harness.seed.organisation({
          id: organisationId,
          provider: "pairing",
          externalId: `fictional-${organisationId.slice(0, 8)}`,
        });
        await harness.seed.addUser({
          id: adminId,
          organisationId,
          subject: pairedSubject(adminId),
          displayName: "Fictional Administrator",
          role: "admin",
          username: `admin-${adminId.slice(0, 8)}`,
        });
        return { organisationId, adminId, caller: await signIn(adminId) };
      };

      test("a new person is registered and paired with an audited invite, and a newer invite replaces the earlier one", async () => {
        const { organisationId, caller } = await organisation();
        const first = await harness.store((store) =>
          issuePairingInviteWith(store, caller, newPerson("Fictional Recipient"), policy),
        );
        expect(first.memberCreated).toBe(true);
        expect(first.invite.startsWith(pairingInvitePrefix)).toBe(true);
        const second = await harness.store((store) =>
          issuePairingInviteWith(store, caller, { memberId: first.memberId }, policy),
        );
        expect(second.memberCreated).toBe(false);

        const invites = await harness.seed.invites(organisationId);
        expect(invites.find((row) => row.id === first.inviteId)?.revokedAt).toBeInstanceOf(Date);
        expect(invites.find((row) => row.id === second.inviteId)?.revokedAt).toBeNull();
        expect(invites.every((row) => row.tokenHash !== first.invite)).toBe(true);

        const audit = await harness.seed.audit(organisationId);
        expect(audit.map((row) => row.action)).toEqual(
          expect.arrayContaining([
            "memberRegistered",
            "pairingInviteCreated",
            "pairingInviteRevoked",
          ]),
        );
        expect(JSON.stringify(audit)).not.toContain(pairingInvitePrefix);
      });

      test("a repeated request ID is refused with the earlier member and creates no second person", async () => {
        const { organisationId, caller } = await organisation();
        const requestId = randomUUID();
        const first = await harness.store((store) =>
          issuePairingInviteWith(
            store,
            caller,
            newPerson("Fictional Requester", { requestId }),
            policy,
          ),
        );
        const before = (await harness.seed.users(organisationId)).length;
        const refusal = await harness.store((store) =>
          Effect.flip(
            issuePairingInviteWith(
              store,
              caller,
              newPerson("Fictional Requester", { requestId }),
              policy,
            ),
          ),
        );
        expect(refusal).toMatchObject({ status: 409, memberId: first.memberId });
        expect((await harness.seed.users(organisationId)).length).toBe(before);
      });

      test("a person who signs in, a deactivated person and an unknown person are refused", async () => {
        const { organisationId, caller } = await organisation();
        const signedIn = randomUUID();
        await harness.seed.addUser({
          id: signedIn,
          organisationId,
          subject: `fictional:${signedIn}`,
          displayName: "Fictional Signed-in",
          role: "member",
          username: `signed-${signedIn.slice(0, 8)}`,
        });
        const deactivated = randomUUID();
        await harness.seed.addUser({
          id: deactivated,
          organisationId,
          subject: pairedSubject(deactivated),
          displayName: "Fictional Deactivated",
          role: "member",
          active: false,
          username: `off-${deactivated.slice(0, 8)}`,
        });
        const refuse = (memberId: string) =>
          harness.store((store) =>
            Effect.flip(issuePairingInviteWith(store, caller, { memberId }, policy)),
          );
        expect(await refuse(signedIn)).toMatchObject({ status: 409 });
        expect(await refuse(deactivated)).toMatchObject({ status: 409 });
        expect(await refuse(randomUUID())).toMatchObject({ status: 404 });
      });

      test("a member who is not an administrator is refused before the transaction", async () => {
        const { organisationId } = await organisation();
        const memberId = randomUUID();
        await harness.seed.addUser({
          id: memberId,
          organisationId,
          subject: pairedSubject(memberId),
          displayName: "Fictional Member",
          role: "member",
          username: `member-${memberId.slice(0, 8)}`,
        });
        const member = await signIn(memberId);
        const refusal = await harness.store((store) =>
          Effect.flip(
            issuePairingInviteWith(store, member, newPerson("Fictional Recipient"), policy),
          ),
        );
        expect(refusal).toMatchObject({ status: 403 });
      });

      test("an unreachable coordinator refuses the invite, rolls back the person it would create and keeps the earlier invite", async () => {
        const { organisationId, caller } = await organisation();
        const earlier = await harness.store((store) =>
          issuePairingInviteWith(store, caller, newPerson("Fictional Earlier"), policy),
        );
        const usersBefore = (await harness.seed.users(organisationId)).length;
        const refusal = await harness.store((store) =>
          Effect.flip(
            issuePairingInviteWith(
              store,
              caller,
              newPerson("Fictional Unreachable", { headscaleCoordinator: unreachable }),
              managed(unreachable, organisationId),
            ),
          ),
        );
        expect(refusal).toMatchObject({ status: 503 });
        expect((await harness.seed.users(organisationId)).length).toBe(usersBefore);
        const invites = await harness.seed.invites(organisationId);
        expect(invites).toHaveLength(1);
        expect(invites.find((row) => row.id === earlier.inviteId)?.revokedAt).toBeNull();
      });

      test("a reachable coordinator returns the enrolment key and records where the invite enrols", async () => {
        const { organisationId, caller } = await organisation();
        const coordinator = fakeCoordinator();
        try {
          const issued = await harness.store((store) =>
            issuePairingInviteWith(
              store,
              caller,
              newPerson("Fictional Enrolled", { headscaleCoordinator: coordinator.url }),
              managed(coordinator.url, organisationId),
            ),
          );
          expect(issued.network).toEqual({ key: "abcdefghijklmnop", coordinator: coordinator.url });
          const row = (await harness.seed.invites(organisationId)).find(
            (invite) => invite.id === issued.inviteId,
          );
          expect(row).toMatchObject({
            headscaleKeyId: "7",
            headscaleCoordinator: coordinator.url,
            headscaleOperator: false,
          });
        } finally {
          coordinator.stop();
        }
      });

      test("a person issues an invite to pair another of their own devices", async () => {
        const { organisationId } = await organisation();
        const self = randomUUID();
        await harness.seed.addUser({
          id: self,
          organisationId,
          subject: pairedSubject(self),
          displayName: "Fictional Owner",
          role: "member",
          username: `owner-${self.slice(0, 8)}`,
        });
        await harness.seed.addDevice({ id: randomUUID(), organisationId, userId: self });
        const owner = await signIn(self);
        const issued = await harness.store((store) =>
          issueOwnPairingInviteWith(store, owner, {}, policy),
        );
        expect(issued).toMatchObject({ memberId: self, memberCreated: false });
      });

      test("an issuer cancels only their own pending invite; a spent one is a conflict", async () => {
        const { organisationId, adminId } = await organisation();
        const first = randomUUID();
        const second = randomUUID();
        await harness.seed.addUser({
          id: first,
          organisationId,
          subject: pairedSubject(first),
          displayName: "Fictional Issuer",
          role: "member",
          username: `issuer-${first.slice(0, 8)}`,
        });
        await harness.seed.addUser({
          id: second,
          organisationId,
          subject: pairedSubject(second),
          displayName: "Fictional Other",
          role: "member",
          username: `other-${second.slice(0, 8)}`,
        });
        await harness.seed.addDevice({ id: randomUUID(), organisationId, userId: first });
        await harness.seed.addDevice({ id: randomUUID(), organisationId, userId: second });
        const issuer = await signIn(first);
        const other = await signIn(second);

        const issued = await harness.store((store) =>
          issueOwnPairingInviteWith(store, issuer, {}, policy),
        );
        // Another member cannot tell it exists.
        expect(
          await harness.store((store) =>
            Effect.flip(cancelOwnPairingInviteWith(store, other, issued.inviteId)),
          ),
        ).toMatchObject({ status: 404 });

        const cancelled = await harness.store((store) =>
          cancelOwnPairingInviteWith(store, issuer, issued.inviteId),
        );
        expect(cancelled.revokedAt).not.toBeNull();
        const audit = await harness.seed.audit(organisationId);
        expect(
          audit.filter(
            (row) =>
              row.action === "pairingInviteRevoked" &&
              row.summary === "Cancelled a pending pairing invite.",
          ),
        ).toHaveLength(1);

        // A second cancellation is a conflict and writes nothing.
        expect(
          await harness.store((store) =>
            Effect.flip(cancelOwnPairingInviteWith(store, issuer, issued.inviteId)),
          ),
        ).toMatchObject({ status: 409 });
        expect(
          (await harness.seed.audit(organisationId)).filter(
            (row) => row.action === "pairingInviteRevoked",
          ),
        ).toHaveLength(1);

        // A redeemed invite is spent: cancellation is a conflict and its device keeps its row.
        const device = randomUUID();
        const spent = randomUUID();
        await harness.seed.addInvite({
          id: spent,
          organisationId,
          userId: first,
          createdById: first,
          redeemedAt: new Date(),
        });
        await harness.seed.addDevice({
          id: device,
          organisationId,
          userId: first,
          pairingInviteId: spent,
          label: "Field laptop",
        });
        expect(
          await harness.store((store) =>
            Effect.flip(cancelOwnPairingInviteWith(store, issuer, spent)),
          ),
        ).toMatchObject({ status: 409 });
        expect(
          await harness.store((store) => ownPairingInviteWith(store, issuer, spent)),
        ).toMatchObject({
          redeemedAt: expect.any(String),
          redeemedDevice: { id: device, label: "Field laptop" },
        });

        // An expired invite is not pending either.
        const expired = randomUUID();
        await harness.seed.addInvite({
          id: expired,
          organisationId,
          userId: first,
          createdById: first,
          expiresAt: new Date(Date.now() - 60_000),
        });
        expect(
          await harness.store((store) =>
            Effect.flip(cancelOwnPairingInviteWith(store, issuer, expired)),
          ),
        ).toMatchObject({ status: 409 });

        // An agent caller, and an invite an administrator issued for this member, are not found.
        const agent = { ...issuer, agentRank: "captain" as const };
        expect(
          await harness.store((store) =>
            Effect.flip(cancelOwnPairingInviteWith(store, agent, issued.inviteId)),
          ),
        ).toMatchObject({ status: 404 });
        const forMember = randomUUID();
        await harness.seed.addInvite({
          id: forMember,
          organisationId,
          userId: first,
          createdById: adminId,
        });
        expect(
          await harness.store((store) =>
            Effect.flip(cancelOwnPairingInviteWith(store, issuer, forMember)),
          ),
        ).toMatchObject({ status: 404 });
      });

      test("the pending list leaves out invites whose issuing device is revoked, and revocation is audited once", async () => {
        const { organisationId, adminId, caller } = await organisation();
        const device = randomUUID();
        await harness.seed.addDevice({
          id: device,
          organisationId,
          userId: adminId,
          revokedAt: new Date(),
        });
        const viaDevice = randomUUID();
        await harness.seed.addInvite({
          id: viaDevice,
          organisationId,
          userId: adminId,
          createdById: adminId,
          createdByCredentialId: device,
        });
        const plain = randomUUID();
        await harness.seed.addInvite({
          id: plain,
          organisationId,
          userId: adminId,
          createdById: adminId,
        });

        const listed = await harness.store((store) =>
          listPendingInvitesWith(store, caller, policy),
        );
        const ids = listed.items.map((item) => item.id);
        expect(ids).toContain(plain);
        expect(ids).not.toContain(viaDevice);

        const revoked = await harness.store((store) => revokeInviteWith(store, caller, plain));
        expect(revoked.revokedAt).not.toBeNull();
        const again = await harness.store((store) => revokeInviteWith(store, caller, plain));
        expect(again.revokedAt).toEqual(revoked.revokedAt);
        const audit = await harness.seed.audit(organisationId);
        expect(audit.filter((row) => row.action === "pairingInviteRevoked")).toHaveLength(1);
        const missing = await harness.store((store) =>
          Effect.flip(revokeInviteWith(store, caller, randomUUID())),
        );
        expect(missing).toMatchObject({ status: 404 });
      });

      test("an enrolment key is minted before the transaction, so an unrelated read is not held behind the coordinator", async () => {
        const { organisationId, caller } = await organisation();
        const unrelated = await organisation();
        const answer = gate();
        const coordinator = recordingCoordinator(answer.opened);
        const issuing = harness.store((store) =>
          issuePairingInviteWith(
            store,
            caller,
            newPerson("Fictional Enrolled", { headscaleCoordinator: coordinator.url }),
            managed(coordinator.url, organisationId),
          ),
        );
        issuing.catch(() => undefined);
        try {
          await coordinator.arrived;
          const read = await Promise.race([
            harness.seed.invites(unrelated.organisationId).then(() => "completed"),
            delay(2_000).then(() => "blocked"),
          ]);
          expect(read).toBe("completed");
          answer.open();
          expect((await issuing).network).toEqual({
            key: "abcdefghijklmnop",
            coordinator: coordinator.url,
          });
        } finally {
          answer.open();
          coordinator.stop();
        }
      });

      test("an issuance whose transaction fails after its key is minted expires the key and writes nothing", async () => {
        const { organisationId, caller } = await organisation();
        const earlier = await harness.store((store) =>
          issuePairingInviteWith(store, caller, newPerson("Fictional Earlier"), policy),
        );
        const usersBefore = (await harness.seed.users(organisationId)).length;
        const coordinator = recordingCoordinator();
        try {
          let failed = false;
          await harness
            .store((store) =>
              issuePairingInviteWith(
                {
                  ...store,
                  transaction: (work, organisation) =>
                    store.transaction(
                      (edits) =>
                        work({
                          ...edits,
                          recordNetwork: () => Effect.die(new Error("forced rollback")),
                        }),
                      organisation,
                    ),
                },
                caller,
                newPerson("Fictional Failing", { headscaleCoordinator: coordinator.url }),
                managed(coordinator.url, organisationId),
              ),
            )
            .catch(() => {
              failed = true;
            });
          expect(failed).toBe(true);
          expect(expiredKey(coordinator)).toEqual({ id: "7" });
          expect((await harness.seed.users(organisationId)).length).toBe(usersBefore);
          const invites = await harness.seed.invites(organisationId);
          expect(invites.map((row) => row.id)).toEqual([earlier.inviteId]);
          expect(invites[0]?.revokedAt).toBeNull();
        } finally {
          coordinator.stop();
        }
      });

      test("an issuance interrupted while its key is minted expires the key and writes nothing", async () => {
        const { organisationId, caller } = await organisation();
        const usersBefore = (await harness.seed.users(organisationId)).length;
        const answer = gate();
        const coordinator = recordingCoordinator(answer.opened);
        try {
          await harness.store((store) =>
            Effect.gen(function* () {
              const issuing = yield* Effect.forkChild(
                issuePairingInviteWith(
                  store,
                  caller,
                  newPerson("Fictional Interrupted", { headscaleCoordinator: coordinator.url }),
                  managed(coordinator.url, organisationId),
                ),
              );
              yield* Effect.promise(() => coordinator.arrived);
              const stopping = yield* Effect.forkChild(Fiber.interrupt(issuing));
              yield* Effect.sleep("50 millis");
              answer.open();
              yield* Fiber.join(stopping);
            }),
          );
          expect(expiredKey(coordinator)).toEqual({ id: "7" });
          expect((await harness.seed.users(organisationId)).length).toBe(usersBefore);
          expect(await harness.seed.invites(organisationId)).toEqual([]);
        } finally {
          answer.open();
          coordinator.stop();
        }
      });

      test("an invitee whose administrator role changes while the key is minted is refused, and the key expires", async () => {
        const { organisationId, caller } = await organisation();
        const candidate = randomUUID();
        await harness.seed.addUser({
          id: candidate,
          organisationId,
          subject: pairedSubject(candidate),
          displayName: "Fictional Candidate",
          role: "admin",
          username: `candidate-${candidate.slice(0, 8)}`,
        });
        const answer = gate();
        const coordinator = recordingCoordinator(answer.opened);
        const issuing = harness.store((store) =>
          issuePairingInviteWith(
            store,
            caller,
            { memberId: candidate, headscaleCoordinator: coordinator.url },
            managed(coordinator.url, organisationId),
          ),
        );
        issuing.catch(() => undefined);
        try {
          await coordinator.arrived;
          await harness.seed.setRole(candidate, "member");
          answer.open();
          expect(await issuing.catch((error: unknown) => error)).toMatchObject({ status: 409 });
          expect(expiredKey(coordinator)).toEqual({ id: "7" });
          expect(await harness.seed.invites(organisationId)).toEqual([]);
        } finally {
          answer.open();
          coordinator.stop();
        }
      });

      test("a refusal decided before the key is minted never calls the coordinator", async () => {
        const { organisationId, caller } = await organisation();
        const requestId = randomUUID();
        await harness.store((store) =>
          issuePairingInviteWith(
            store,
            caller,
            newPerson("Fictional Requester", { requestId }),
            policy,
          ),
        );
        const coordinator = recordingCoordinator();
        try {
          const repeated = await harness.store((store) =>
            Effect.flip(
              issuePairingInviteWith(
                store,
                caller,
                newPerson("Fictional Requester", {
                  requestId,
                  headscaleCoordinator: coordinator.url,
                }),
                managed(coordinator.url, organisationId),
              ),
            ),
          );
          expect(repeated).toMatchObject({ status: 409 });
          const lapsed = await harness.store((store) =>
            Effect.flip(
              issuePairingInviteWith(
                store,
                caller,
                {
                  displayName: "Fictional Lapsed",
                  expiresInSeconds: 0,
                  headscaleCoordinator: coordinator.url,
                },
                managed(coordinator.url, organisationId),
              ),
            ),
          );
          expect(lapsed).toMatchObject({ status: 409 });
          expect(coordinator.requests).toEqual([]);
        } finally {
          coordinator.stop();
        }
      });

      test("a managed issuance keeps its key, revokes the earlier invite, and expires its key with the invite", async () => {
        const { organisationId, caller } = await organisation();
        const earlier = await harness.store((store) =>
          issuePairingInviteWith(store, caller, newPerson("Fictional Recipient"), policy),
        );
        const coordinator = recordingCoordinator();
        try {
          const issued = await harness.store((store) =>
            issuePairingInviteWith(
              store,
              caller,
              { memberId: earlier.memberId, headscaleCoordinator: coordinator.url },
              managed(coordinator.url, organisationId),
            ),
          );
          expect(expiredKey(coordinator)).toBeUndefined();
          const invites = await harness.seed.invites(organisationId);
          expect(invites.find((row) => row.id === earlier.inviteId)?.revokedAt).toBeInstanceOf(
            Date,
          );
          const row = invites.find((invite) => invite.id === issued.inviteId);
          expect(row).toMatchObject({
            headscaleKeyId: "7",
            headscaleCoordinator: coordinator.url,
            headscaleOperator: false,
            revokedAt: null,
          });
          const minted = coordinator.requests.find(
            (request) => request.path === "/api/v1/preauthkey",
          );
          const sent = minted?.body as { readonly expiration: string } | undefined;
          expect(sent?.expiration).toBe(row?.expiresAt.toISOString());
        } finally {
          coordinator.stop();
        }
      });

      test("an invite whose lifetime ends while its key is minted is refused, and the key expires", async () => {
        const { organisationId, caller } = await organisation();
        const coordinator = recordingCoordinator(delay(2_000));
        const issuing = harness.store((store) =>
          issuePairingInviteWith(
            store,
            caller,
            {
              displayName: "Fictional Lingering",
              expiresInSeconds: 1,
              headscaleCoordinator: coordinator.url,
            },
            managed(coordinator.url, organisationId),
          ),
        );
        issuing.catch(() => undefined);
        try {
          expect(await issuing.catch((error: unknown) => error)).toMatchObject({ status: 409 });
          expect(keyCounts(coordinator)).toEqual({ minted: 1, expired: 1 });
          expect(await harness.seed.invites(organisationId)).toEqual([]);
        } finally {
          coordinator.stop();
        }
      });

      test("a failure after the commit keeps the key the committed invite names", async () => {
        const { organisationId, caller } = await organisation();
        const coordinator = recordingCoordinator();
        try {
          let failed = false;
          await harness
            .store((store) =>
              issuePairingInviteWith(
                {
                  ...store,
                  transaction: (work, organisation) =>
                    store
                      .transaction(work, organisation)
                      .pipe(Effect.andThen(Effect.die(new Error("forced after commit")))),
                },
                caller,
                newPerson("Fictional Committed", { headscaleCoordinator: coordinator.url }),
                managed(coordinator.url, organisationId),
              ),
            )
            .catch(() => {
              failed = true;
            });
          expect(failed).toBe(true);
          expect(keyCounts(coordinator)).toEqual({ minted: 1, expired: 0 });
          const invites = await harness.seed.invites(organisationId);
          expect(invites.map((row) => row.headscaleKeyId)).toEqual(["7"]);
        } finally {
          coordinator.stop();
        }
      });

      test("concurrent issuances of one request commit once, and the refused one's key expires", async () => {
        const { organisationId, caller } = await organisation();
        const requestId = randomUUID();
        const coordinator = recordingCoordinator();
        try {
          const attempts = await Promise.allSettled(
            [0, 1].map(() =>
              harness.store((store) =>
                issuePairingInviteWith(
                  store,
                  caller,
                  newPerson("Fictional Twin", { requestId, headscaleCoordinator: coordinator.url }),
                  managed(coordinator.url, organisationId),
                ),
              ),
            ),
          );
          expect(attempts.filter((attempt) => attempt.status === "fulfilled")).toHaveLength(1);
          const refused = attempts.find((attempt) => attempt.status === "rejected");
          expect(refused?.status === "rejected" && refused.reason).toMatchObject({ status: 409 });
          const invites = await harness.seed.invites(organisationId);
          expect(invites).toHaveLength(1);
          const counts = keyCounts(coordinator);
          expect(counts.minted - counts.expired).toBe(1);
          expect(expiredKey(coordinator)).not.toEqual({ id: invites[0]?.headscaleKeyId });
        } finally {
          coordinator.stop();
        }
      });
    },
  );
}
