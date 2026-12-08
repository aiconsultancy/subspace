import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Exit, Result, Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { type Member, pairedSubject, signedInAs } from "../src/identity";
import type { Caller } from "../src/people";
import { problemTypes } from "../src/problems";
import * as postgres from "../src/schema";
import type { InviteRouteStore } from "../src/stores/invite-routes/contract";
import { cancelOwnPairingInviteWith } from "../src/stores/invite-routes/policy";
import { inviteRouteStorePostgres } from "../src/stores/invite-routes/postgres";
import { inviteRouteStoreSqlite } from "../src/stores/invite-routes/sqlite";
import { mintPairingInvite } from "../src/stores/pairing-invite-ops/protocol";
import type { RedemptionStore } from "../src/stores/pairing-redemption/contract";
import { redemptionStorePostgres } from "../src/stores/pairing-redemption/postgres";
import { type RedemptionSettings, redeemWith } from "../src/stores/pairing-redemption/policy";
import { redemptionStoreSqlite } from "../src/stores/pairing-redemption/sqlite";
import { type AgentKey, agentKey } from "./certificates";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * One invite, a cancellation and a redemption started together, on SQLite and PostgreSQL. The
 * organisation lock or SQLite's BEGIN IMMEDIATE decides which commits; exactly one must win,
 * and the invite, the credential and the audit rows must agree with that winner.
 */

type Seeded = {
  readonly organisationId: string;
  readonly userId: string;
  readonly inviteId: string;
  readonly token: string;
  readonly key: AgentKey;
};

type Outcome<A> = Result.Result<A, unknown>;

type Harness = {
  readonly cancel: (
    caller: Caller,
    inviteId: string,
  ) => Promise<Outcome<{ readonly revokedAt: string | null }>>;
  readonly redeem: (
    token: string,
    key: AgentKey,
  ) => Promise<Outcome<{ readonly credentialId: string }>>;
  readonly seed: () => Promise<Seeded>;
  readonly caller: (userId: string) => Promise<Member>;
  readonly invite: (
    inviteId: string,
  ) => Promise<{ readonly redeemedAt: Date | null; readonly revokedAt: Date | null }>;
  readonly credentials: (inviteId: string) => Promise<number>;
  readonly audits: (
    inviteId: string,
  ) => Promise<readonly { readonly action: string; readonly summary: string }[]>;
  readonly close: () => Promise<void>;
};

const settings: RedemptionSettings = {
  providers: new Set(["pairing"]),
  workosSignInDisabled: false,
  entraAdminRole: null,
  headscale: null,
};

const sqliteOutcome = <A, E>(effect: Effect.Effect<A, E>): Promise<Outcome<A>> =>
  Effect.runPromise(Effect.result(effect));

async function sqliteHarness(): Promise<Harness> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const db: SqliteDatabase = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  const inviteStore: InviteRouteStore = inviteRouteStoreSqlite(db);
  const redemptionStore: RedemptionStore = redemptionStoreSqlite(db);
  return {
    cancel: (caller, inviteId) =>
      sqliteOutcome(cancelOwnPairingInviteWith(inviteStore, caller, inviteId)),
    redeem: (token, key) =>
      sqliteOutcome(
        redeemWith(redemptionStore, settings, { invite: token, certificate: key.certificate }),
      ),
    seed: async () => {
      const organisationId = randomUUID();
      const userId = randomUUID();
      const inviteId = randomUUID();
      const { token, hash } = mintPairingInvite(inviteId);
      const key = agentKey();
      await Effect.runPromise(
        Effect.gen(function* () {
          yield* db.insert(sqlite.organisations).values({
            id: organisationId,
            provider: "pairing",
            externalId: `fictional-${organisationId.slice(0, 8)}`,
          });
          yield* db.insert(sqlite.users).values({
            id: userId,
            organisationId,
            subject: pairedSubject(userId),
            displayName: "Fictional Pairer",
            username: `pairer-${userId.slice(0, 8)}`,
          });
          yield* db.insert(sqlite.pairingInvites).values({
            id: inviteId,
            organisationId,
            userId,
            createdById: userId,
            tokenHash: hash,
            expiresAt: new Date(Date.now() + 3_600_000),
          });
        }),
      );
      return { organisationId, userId, inviteId, token, key };
    },
    caller: (userId) =>
      Effect.runPromise(
        Effect.map(
          db.select().from(sqlite.users).where(eq(sqlite.users.id, userId)),
          ([row]) => row!,
        ),
      ),
    invite: (inviteId) =>
      Effect.runPromise(
        Effect.map(
          db
            .select({
              redeemedAt: sqlite.pairingInvites.redeemedAt,
              revokedAt: sqlite.pairingInvites.revokedAt,
            })
            .from(sqlite.pairingInvites)
            .where(eq(sqlite.pairingInvites.id, inviteId)),
          ([row]) => row!,
        ),
      ),
    credentials: (inviteId) =>
      Effect.runPromise(
        Effect.map(
          db
            .select({ id: sqlite.agentCredentials.id })
            .from(sqlite.agentCredentials)
            .where(eq(sqlite.agentCredentials.pairingInviteId, inviteId)),
          (rows) => rows.length,
        ),
      ),
    audits: (inviteId) =>
      Effect.runPromise(
        db
          .select({ action: sqlite.auditLogs.action, summary: sqlite.auditLogs.summary })
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.entityId, inviteId)),
      ),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
}

async function postgresHarness(url: string): Promise<Harness> {
  const layer = databaseLayer(url, 4);
  const withDb = <A>(work: (db: Database["Service"]) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.flatMap(Database, work).pipe(Effect.provide(layer)));
  return {
    cancel: (caller, inviteId) =>
      withDb((db) =>
        Effect.result(cancelOwnPairingInviteWith(inviteRouteStorePostgres(db), caller, inviteId)),
      ),
    redeem: (token, key) =>
      withDb((db) =>
        Effect.result(
          redeemWith(redemptionStorePostgres(db), settings, {
            invite: token,
            certificate: key.certificate,
          }),
        ),
      ),
    seed: async () => {
      const organisationId = randomUUID();
      const userId = randomUUID();
      const inviteId = randomUUID();
      const { token, hash } = mintPairingInvite(inviteId);
      const key = agentKey();
      await withDb((db) =>
        Effect.gen(function* () {
          yield* db.insert(postgres.organisations).values({
            id: organisationId,
            provider: "pairing",
            externalId: `fictional-${organisationId.slice(0, 8)}`,
          });
          yield* db.insert(postgres.users).values({
            id: userId,
            organisationId,
            subject: pairedSubject(userId),
            displayName: "Fictional Pairer",
            username: `pairer-${userId.slice(0, 8)}`,
          });
          yield* db.insert(postgres.pairingInvites).values({
            id: inviteId,
            organisationId,
            userId,
            createdById: userId,
            tokenHash: hash,
            expiresAt: new Date(Date.now() + 3_600_000),
          });
        }),
      );
      return { organisationId, userId, inviteId, token, key };
    },
    caller: (userId) =>
      withDb((db) =>
        Effect.map(
          db.select().from(postgres.users).where(eq(postgres.users.id, userId)),
          ([row]) => row!,
        ),
      ),
    invite: (inviteId) =>
      withDb((db) =>
        Effect.map(
          db
            .select({
              redeemedAt: postgres.pairingInvites.redeemedAt,
              revokedAt: postgres.pairingInvites.revokedAt,
            })
            .from(postgres.pairingInvites)
            .where(eq(postgres.pairingInvites.id, inviteId)),
          ([row]) => row!,
        ),
      ),
    credentials: (inviteId) =>
      withDb((db) =>
        Effect.map(
          db
            .select({ id: postgres.agentCredentials.id })
            .from(postgres.agentCredentials)
            .where(eq(postgres.agentCredentials.pairingInviteId, inviteId)),
          (rows) => rows.length,
        ),
      ),
    audits: (inviteId) =>
      withDb((db) =>
        db
          .select({ action: postgres.auditLogs.action, summary: postgres.auditLogs.summary })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.entityId, inviteId)),
      ),
    close: async () => {},
  };
}

function cases(open: () => Promise<Harness>) {
  let harness: Harness;
  beforeAll(async () => {
    harness = await open();
  });
  afterAll(async () => {
    await harness?.close();
  });

  const callerFor = async (userId: string) => ({
    ...signedInAs(await harness.caller(userId), "provisioned"),
    tokenExpiresAt: 0,
  });

  /** The cancellation committed first: the invite is revoked and the redemption paired nothing. */
  const expectCancellationWon = async (
    seeded: Seeded,
    cancelled: Outcome<{ readonly revokedAt: string | null }>,
    redeemed: Outcome<{ readonly credentialId: string }>,
  ) => {
    expect(Result.isSuccess(cancelled)).toBe(true);
    expect(Result.isFailure(redeemed) && redeemed.failure).toMatchObject({
      type: problemTypes.pairingInviteUnusable,
      status: 401,
    });
    expect((await harness.invite(seeded.inviteId)).revokedAt).toBeInstanceOf(Date);
    expect((await harness.invite(seeded.inviteId)).redeemedAt).toBeNull();
    expect(await harness.credentials(seeded.inviteId)).toBe(0);
    const audit = await harness.audits(seeded.inviteId);
    expect(audit.map((row) => row.action)).toEqual(["pairingInviteRevoked"]);
    expect(audit[0]?.summary).toBe("Cancelled a pending pairing invite.");
  };

  /** The redemption committed first: its device is kept and the cancellation is a conflict. */
  const expectRedemptionWon = async (
    seeded: Seeded,
    cancelled: Outcome<{ readonly revokedAt: string | null }>,
    redeemed: Outcome<{ readonly credentialId: string }>,
  ) => {
    expect(Result.isFailure(cancelled) && cancelled.failure).toMatchObject({ status: 409 });
    if (!Result.isSuccess(redeemed)) throw new Error("The redemption did not commit.");
    expect((await harness.invite(seeded.inviteId)).redeemedAt).toBeInstanceOf(Date);
    expect((await harness.invite(seeded.inviteId)).revokedAt).toBeNull();
    expect(await harness.credentials(seeded.inviteId)).toBe(1);
    // Redemption audits the new credential against its own ID and the invite against the invite's.
    const inviteAudit = await harness.audits(seeded.inviteId);
    expect(inviteAudit.map((row) => row.action)).toEqual(["pairingInviteRedeemed"]);
    const credentialAudit = await harness.audits(redeemed.success.credentialId);
    expect(credentialAudit.map((row) => row.action)).toEqual(["deviceCredentialAdded"]);
  };

  test("a cancellation that commits first makes the redemption fail", async () => {
    const seeded = await harness.seed();
    const cancelled = await harness.cancel(await callerFor(seeded.userId), seeded.inviteId);
    const redeemed = await harness.redeem(seeded.token, seeded.key);
    await expectCancellationWon(seeded, cancelled, redeemed);
  });

  test("a redemption that commits first makes the cancellation a conflict", async () => {
    const seeded = await harness.seed();
    const redeemed = await harness.redeem(seeded.token, seeded.key);
    const cancelled = await harness.cancel(await callerFor(seeded.userId), seeded.inviteId);
    await expectRedemptionWon(seeded, cancelled, redeemed);
  });

  test("exactly one of a simultaneous cancellation and redemption wins", async () => {
    const seeded = await harness.seed();
    const caller = await callerFor(seeded.userId);
    let release!: () => void;
    const start = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cancel = start.then(() => harness.cancel(caller, seeded.inviteId));
    const redeem = start.then(() => harness.redeem(seeded.token, seeded.key));
    release();
    const [cancelled, redeemed] = await Promise.all([cancel, redeem]);

    const successes = Number(Result.isSuccess(cancelled)) + Number(Result.isSuccess(redeemed));
    expect(successes).toBe(1);
    if (Result.isSuccess(cancelled)) await expectCancellationWon(seeded, cancelled, redeemed);
    else await expectRedemptionWon(seeded, cancelled, redeemed);
  });
}

describe("a cancellation racing a redemption on SQLite", () => {
  cases(sqliteHarness);
});

describe.skipIf(!testDatabase)("a cancellation racing a redemption on PostgreSQL", () => {
  let fixture: Awaited<ReturnType<typeof isolatedDatabase>>;
  cases(async () => {
    fixture = await isolatedDatabase("pairing_cancel_race");
    return postgresHarness(fixture.url);
  });
  afterAll(async () => {
    await fixture?.drop();
  });
});
