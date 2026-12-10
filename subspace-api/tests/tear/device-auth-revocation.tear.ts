/**
 * Device pairing, token replay and cascading device revocation, driven through the real policy
 * functions over a migrated SQLite database. Each trial owns a fresh database copied from a
 * template, and every action goes through the same Effect stores the API uses.
 *
 * The model issues invites by a person or by one of their paired devices, redeems them with a
 * small pool of certificates (so a certificate is sometimes offered twice), signs and verifies
 * device tokens with fresh and repeated `jti` values, revokes devices while other actions run,
 * and moves the clock past token expiry. Its invariants are facts the API promises rather than a
 * second implementation of its policy: an invite pairs one device, a certificate is registered
 * once, a `jti` is accepted once, a revoked device takes every descendant and pending invite it
 * issued with it and then refuses every token, and no expired token is accepted. Verification is
 * offered for recently revoked devices and for tokens minted before the clock moved, so those
 * last two invariants are exercised rather than vacuous. One action advances twice before issuing
 * and redeeming an invite, so the model also checks that a new invite keeps its full lifetime.
 */
import { assert, choice, host, test, type Choice, type VirtualHostClock } from "@anomaly/tear/mbt";
import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asc, eq } from "drizzle-orm";
import { Effect, Exit, Result, Scope } from "effect";
import { type KeyTokenPolicy, verifyKeyTokenWith } from "../../src/agent-keys";
import { type Provider } from "../../src/config";
import { openSqlite, type SqliteDatabase } from "../../src/db/sqlite";
import { migrateSqlite } from "../../src/db/sqlite-migrations";
import * as sqlite from "../../src/db/sqlite-schema";
import {
  revokeDevicesWith,
  type DeviceRevoker,
  type RevokedDevice,
} from "../../src/device-revocation";
import type { DeviceCascade } from "../../src/stores/devices/contract";
import { deviceStoreSqlite } from "../../src/stores/devices/sqlite";
import { keyTokenStoreSqlite } from "../../src/stores/key-token/sqlite";
import { pairingInviteEditsSqlite } from "../../src/stores/pairing-invite-ops/sqlite";
import { issueInviteWith } from "../../src/stores/pairing-invite-ops/policy";
import { redeemWith, type RedemptionSettings } from "../../src/stores/pairing-redemption/policy";
import { redemptionStoreSqlite } from "../../src/stores/pairing-redemption/sqlite";
import { claimTokenSqlite } from "../../src/stores/token-replay/sqlite";
import { certificateDer, deviceToken, fingerprintOf, pem, type AgentKey } from "../certificates";

const audience = "https://api.example.com";
const organisationId = "00000000-0000-4000-8000-000000000001";
const memberId = "00000000-0000-4000-8000-000000000002";
const rootDeviceId = "00000000-0000-4000-8000-000000000003";
const keyCount = 4;
const inviteLifetimeMs = 3_600_000;
const tokenLifetimeSeconds = 300;
const advanceMs = 1_800_000;

const settings: RedemptionSettings = {
  providers: new Set<Provider>(["dev"]),
  workosSignInDisabled: false,
  entraAdminRole: null,
  headscale: null,
};

const policy: KeyTokenPolicy = {
  agentAudience: audience,
  deviceAudience: audience,
  providers: new Set<Provider>(["dev"]),
};

/** A deterministic Ed25519 key and certificate, so a trial replays byte for byte. */
function deterministicKey(seed: string): AgentKey & { readonly privateKey: KeyObject } {
  const digest = createHash("sha256").update(`tear-device-auth-${seed}`).digest();
  const pkcs8 = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), digest]);
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const publicKey = createPublicKey(privateKey);
  const der = certificateDer(
    "ed25519",
    { publicKey, privateKey },
    {
      notBefore: new Date("2026-01-01T00:00:00.000Z"),
      notAfter: new Date("2027-01-01T00:00:00.000Z"),
    },
  );
  return {
    kind: "ed25519",
    publicKey,
    privateKey,
    der,
    certificate: pem(der),
    fingerprint: fingerprintOf(der),
    alg: "EdDSA",
  };
}

const keys = Array.from({ length: keyCount }, (_, index) => deterministicKey(String(index)));
/** A key reserved for the invite issued after two clock advances. */
const freshKey = deterministicKey("fresh-after-advance");
const freshKeyIndex = keyCount;

const migrationsFolder = fileURLToPath(new URL("../../drizzle-sqlite", import.meta.url));

/** One migrated database, copied per trial: migrations cost more than the whole model run. */
let template: Promise<{ readonly directory: string; readonly path: string }> | undefined;
let templateDirectory: string | undefined;
process.once("exit", () => {
  if (templateDirectory) rmSync(templateDirectory, { recursive: true, force: true });
});
function templateDatabase() {
  template ??= (async () => {
    const directory = await mkdtemp(join(tmpdir(), "tear-device-auth-template-"));
    templateDirectory = directory;
    const path = join(directory, "subspace.db");
    await Effect.runPromise(migrateSqlite(path, migrationsFolder));
    return { directory, path };
  })();
  return template;
}

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

const problemType = (error: unknown) =>
  typeof error === "object" && error !== null && "type" in error && typeof error.type === "string"
    ? error.type
    : "error";

interface SessionInvite {
  readonly token: string;
  readonly issuerDeviceId: string | null;
}

interface SessionDevice {
  readonly id: string;
  readonly fingerprint: string;
  readonly key: number;
  readonly invite: number | null;
}

interface App {
  readonly db: SqliteDatabase;
  readonly scope: Scope.Closeable;
  readonly directory: string;
  readonly clock: VirtualHostClock;
  readonly member: typeof sqlite.users.$inferSelect;
  readonly bug?: string;
  readonly dbNow: number;
  offsetMs: number;
  nextId: number;
  staleSeq: number;
  freshStarted: boolean;
  invites: (SessionInvite | null)[];
  devices: (SessionDevice | null)[];
  tokens: Map<string, { readonly token: string; readonly expMs: number }>;
}

type Action =
  | { readonly op: "issue"; readonly byMember: boolean; readonly device: number | null }
  | { readonly op: "redeem"; readonly invite: number; readonly key: number }
  | {
      readonly op: "verify";
      readonly device: number;
      readonly jti: string;
      readonly mode: "fresh" | "last";
    }
  | { readonly op: "revoke"; readonly device: number }
  | { readonly op: "advance"; readonly ms: number }
  | { readonly op: "verifyStale"; readonly device: number }
  | { readonly op: "freshInvite" };

type Reply =
  | {
      readonly op: "issue";
      readonly index: number | null;
      readonly id: string | null;
      readonly issuerDeviceId: string | null;
      readonly issued: boolean;
    }
  | {
      readonly op: "redeem";
      readonly invite: number;
      readonly key: number;
      readonly redeemed: boolean;
      readonly reason: string;
      readonly fingerprint: string | null;
      readonly deviceIndex: number | null;
    }
  | {
      readonly op: "verify";
      readonly device: number;
      readonly jti: string;
      readonly mode: "fresh" | "last";
      readonly accepted: boolean;
      readonly reason: string;
      readonly fingerprint: string | null;
      readonly expMs: number;
      readonly nowMs: number;
    }
  | {
      readonly op: "revoke";
      readonly device: number;
      readonly devices: number;
      readonly invites: number;
    }
  | { readonly op: "advance"; readonly ms: number }
  | { readonly op: "skipped"; readonly reason: string };

interface InviteSnapshot {
  readonly id: string;
  readonly issuerFingerprint: string | null;
  readonly redeemed: boolean;
  readonly revoked: boolean;
}

interface DeviceSnapshot {
  readonly fingerprint: string;
  readonly pairingInviteId: string | null;
  readonly revoked: boolean;
}

interface Snapshot {
  readonly devices: readonly DeviceSnapshot[];
  readonly invites: readonly InviteSnapshot[];
  readonly tokenIds: readonly { readonly fingerprint: string; readonly jti: string }[];
}

interface InviteState {
  readonly id: string;
  readonly issuerDeviceId: string | null;
}

interface DeviceState {
  readonly fingerprint: string;
  readonly invite: number | null;
}

interface Acceptance {
  readonly fingerprint: string;
  readonly jti: string;
  readonly step: number;
}

interface RevokeEvent {
  readonly root: string;
  readonly step: number;
}

interface State {
  invites: (InviteState | null)[];
  devices: (DeviceState | null)[];
  redemptions: number[];
  pairedKey: (string | null)[];
  acceptances: Acceptance[];
  revokes: RevokeEvent[];
  freshTried: boolean;
}

const inviteUuid = (value: number) =>
  `00000000-0000-4000-8000-${value.toString(16).padStart(12, "0")}`;

async function seed(db: SqliteDatabase) {
  const rootKey = keys[0]!;
  await run(
    db.insert(sqlite.organisations).values({
      id: organisationId,
      provider: "dev",
      externalId: "tear-device-auth",
    }),
  );
  const member = await run(
    db
      .insert(sqlite.users)
      .values({
        id: memberId,
        organisationId,
        subject: "subspace-member:tear-device-auth",
        displayName: "Tear Example Member",
        role: "admin",
      })
      .returning()
      .pipe(Effect.map(([row]) => row!)),
  );
  await run(
    db.insert(sqlite.agentCredentials).values({
      id: rootDeviceId,
      organisationId,
      userId: memberId,
      fingerprint: rootKey.fingerprint,
      algorithm: "EdDSA",
      certificate: rootKey.certificate,
      publicKey: rootKey.publicKey.export({ type: "spki", format: "pem" }).toString(),
      scopes: ["api", "irc"],
      label: "root device",
    }),
  );
  return member;
}

const hostApp = host<App, Action, Reply, Snapshot>({
  async open(ctx) {
    const template = await templateDatabase();
    const directory = await mkdtemp(join(ctx.dataDir, "trial-"));
    const path = join(directory, "subspace.db");
    await copyFile(template.path, path);
    const scope = await run(Scope.make());
    const db = await run(openSqlite(path).pipe(Effect.provideService(Scope.Scope, scope)));
    const member = await seed(db);
    const rows = await run(
      db.$client<{
        now: number;
      }>`select (cast(round(unixepoch('subsec') * 1000) as integer)) as now`,
    );
    const now = rows[0]?.now;
    if (now === undefined) throw new Error("the database did not report its clock");
    return {
      db,
      scope,
      directory,
      clock: ctx.clock!,
      member,
      bug: ctx.bug,
      dbNow: now,
      offsetMs: 0,
      nextId: 1,
      staleSeq: 0,
      freshStarted: false,
      invites: [],
      devices: [{ id: rootDeviceId, fingerprint: keys[0]!.fingerprint, key: 0, invite: null }],
      tokens: new Map(),
    };
  },
  async act(app, action) {
    switch (action.op) {
      case "issue":
        return issue(app, action);
      case "redeem":
        return redeem(app, action);
      case "verify":
        return verify(app, action);
      case "revoke":
        return revoke(app, action);
      case "advance":
        return advance(app, action);
      case "verifyStale":
        return verifyStale(app, action);
      case "freshInvite":
        return freshInvite(app);
    }
  },
  async observe(app) {
    const devices = await run(
      app.db
        .select({
          fingerprint: sqlite.agentCredentials.fingerprint,
          pairingInviteId: sqlite.agentCredentials.pairingInviteId,
          revokedAt: sqlite.agentCredentials.revokedAt,
        })
        .from(sqlite.agentCredentials)
        .orderBy(asc(sqlite.agentCredentials.fingerprint)),
    );
    const invites = await run(
      app.db
        .select({
          id: sqlite.pairingInvites.id,
          issuerFingerprint: sqlite.agentCredentials.fingerprint,
          redeemedAt: sqlite.pairingInvites.redeemedAt,
          revokedAt: sqlite.pairingInvites.revokedAt,
        })
        .from(sqlite.pairingInvites)
        .leftJoin(
          sqlite.agentCredentials,
          eq(sqlite.agentCredentials.id, sqlite.pairingInvites.createdByCredentialId),
        )
        .orderBy(asc(sqlite.pairingInvites.id)),
    );
    const tokenIds = await run(
      app.db
        .select({
          fingerprint: sqlite.agentCredentials.fingerprint,
          jti: sqlite.agentTokenIds.jti,
        })
        .from(sqlite.agentTokenIds)
        .innerJoin(
          sqlite.agentCredentials,
          eq(sqlite.agentCredentials.id, sqlite.agentTokenIds.credentialId),
        )
        .orderBy(asc(sqlite.agentCredentials.fingerprint), asc(sqlite.agentTokenIds.jti)),
    );
    return {
      devices: devices.map((row) => ({
        fingerprint: row.fingerprint,
        pairingInviteId: row.pairingInviteId,
        revoked: row.revokedAt !== null,
      })),
      invites: invites.map((row) => ({
        id: row.id,
        issuerFingerprint: row.issuerFingerprint,
        redeemed: row.redeemedAt !== null,
        revoked: row.revokedAt !== null,
      })),
      tokenIds,
    } satisfies Snapshot;
  },
  async close(app) {
    await run(Scope.close(app.scope, Exit.void));
    await rm(app.directory, { recursive: true, force: true });
  },
  clock: "virtual",
});

/** Issues an invite for the member, either as themselves or from a device they still hold. */
async function issue(app: App, action: Extract<Action, { op: "issue" }>): Promise<Reply> {
  let issuerDeviceId: string | null = null;
  if (!action.byMember) {
    const device = app.devices[action.device ?? -1] ?? null;
    if (!device) return { op: "issue", index: null, id: null, issuerDeviceId: null, issued: false };
    const [row] = await run(
      app.db
        .select({ revokedAt: sqlite.agentCredentials.revokedAt })
        .from(sqlite.agentCredentials)
        .where(eq(sqlite.agentCredentials.id, device.id)),
    );
    if (!row || row.revokedAt !== null)
      return {
        op: "issue",
        index: null,
        id: null,
        issuerDeviceId: device.id,
        issued: false,
      };
    issuerDeviceId = device.id;
  }
  // Reserve the identifier and slot before awaiting: a round can issue two invites at once.
  const id = inviteUuid(app.nextId);
  const index = app.invites.length;
  app.nextId += 1;
  app.invites.push(null);
  // The invite route rechecks the signing device under its write transaction, as the API does:
  // an issue that raced a revocation of that device creates nothing.
  const issued = await run(
    app.db.transaction((tx) =>
      Effect.gen(function* () {
        if (issuerDeviceId) {
          const [row] = yield* tx
            .select({ revokedAt: sqlite.agentCredentials.revokedAt })
            .from(sqlite.agentCredentials)
            .where(eq(sqlite.agentCredentials.id, issuerDeviceId));
          if (!row || row.revokedAt !== null) return null;
        }
        return yield* issueInviteWith(pairingInviteEditsSqlite(tx), {
          id,
          organisationId,
          userId: memberId,
          createdById: memberId,
          createdByCredentialId: issuerDeviceId,
          now: new Date(app.dbNow),
          expiresAt: new Date(app.dbNow + inviteLifetimeMs),
        });
      }),
    ),
  );
  if (!issued) {
    app.invites[index] = null;
    return { op: "issue", index: null, id: null, issuerDeviceId, issued: false };
  }
  app.invites[index] = { token: issued.token, issuerDeviceId };
  return { op: "issue", index, id, issuerDeviceId, issued: true };
}

async function redeem(app: App, action: Extract<Action, { op: "redeem" }>): Promise<Reply> {
  const invite = app.invites[action.invite] ?? null;
  const key = keys[action.key];
  if (!invite || !key)
    return {
      op: "redeem",
      invite: action.invite,
      key: action.key,
      redeemed: false,
      reason: "missing",
      fingerprint: null,
      deviceIndex: null,
    };
  // Reserve the device slot before awaiting, so two successes in a round keep distinct indexes.
  const index = app.devices.length;
  app.devices.push(null);
  const result = await run(
    Effect.result(
      redeemWith(redemptionStoreSqlite(app.db), settings, {
        invite: invite.token,
        certificate: key.certificate,
        label: null,
      }),
    ),
  );
  const paired = Result.isSuccess(result) ? result.success : undefined;
  if (!paired) {
    app.devices[index] = null;
    return {
      op: "redeem",
      invite: action.invite,
      key: action.key,
      redeemed: false,
      reason: problemType(Result.isFailure(result) ? result.failure : undefined),
      fingerprint: null,
      deviceIndex: null,
    };
  }
  app.devices[index] = {
    id: paired.credentialId,
    fingerprint: key.fingerprint,
    key: action.key,
    invite: action.invite,
  };
  return {
    op: "redeem",
    invite: action.invite,
    key: action.key,
    redeemed: true,
    reason: "redeemed",
    fingerprint: key.fingerprint,
    deviceIndex: index,
  };
}

async function checkDeviceToken(
  app: App,
  deviceIndex: number,
  jti: string,
  mode: "fresh" | "last",
  token: string,
  expMs: number,
): Promise<Reply> {
  const device = app.devices[deviceIndex] ?? null;
  const nowMs = Date.now();
  const store = keyTokenStoreSqlite(app.db);
  const buggyStore =
    app.bug === "allow-jti-replay"
      ? {
          ...store,
          // The token is still recorded, but a second use is announced as accepted.
          claim: (claim: { credentialId: string; jti: string; expiresAt: Date }) =>
            claimTokenSqlite(app.db, claim).pipe(Effect.as("accepted" as const)),
        }
      : app.bug === "accept-revoked-device-token"
        ? {
            ...store,
            // A revoked credential is announced as active, so its still-valid token verifies.
            findCredentials: (fingerprint: string) =>
              store
                .findCredentials(fingerprint)
                .pipe(
                  Effect.flatMap((rows) =>
                    rows.length > 0
                      ? Effect.succeed(rows)
                      : store.findRevokedCredentials(fingerprint),
                  ),
                ),
          }
        : store;
  const result = await run(Effect.result(verifyKeyTokenWith(buggyStore, token, policy)));
  const accepted = Result.isSuccess(result);
  return {
    op: "verify",
    device: deviceIndex,
    jti,
    mode,
    accepted,
    reason: accepted
      ? "accepted"
      : problemType(Result.isFailure(result) ? result.failure : undefined),
    fingerprint: accepted && device ? device.fingerprint : null,
    expMs,
    nowMs,
  };
}

async function verify(app: App, action: Extract<Action, { op: "verify" }>): Promise<Reply> {
  const device = app.devices[action.device] ?? null;
  const key = device ? keys[device.key] : undefined;
  if (!device || !key)
    return {
      op: "verify",
      device: action.device,
      jti: action.jti,
      mode: action.mode,
      accepted: false,
      reason: "missing",
      fingerprint: null,
      expMs: 0,
      nowMs: app.dbNow,
    };
  const issuedAt = Math.floor(Date.now() / 1000);
  const tokenKey = `${action.device}:${action.jti}`;
  const stored = app.tokens.get(tokenKey);
  const token =
    action.mode === "last" && stored
      ? stored.token
      : await deviceToken(key, audience, {
          issuedAt,
          lifetime: tokenLifetimeSeconds,
          claims: { jti: action.jti },
        });
  const expMs =
    stored && action.mode === "last" ? stored.expMs : (issuedAt + tokenLifetimeSeconds) * 1000;
  app.tokens.set(tokenKey, { token, expMs });
  return checkDeviceToken(app, action.device, action.jti, action.mode, token, expMs);
}

async function revokeDevice(app: App, deviceIndex: number): Promise<Reply> {
  const device = app.devices[deviceIndex] ?? null;
  if (!device) return { op: "revoke", device: deviceIndex, devices: 0, invites: 0 };
  // A planted bug that reports a revocation without marking the target.
  if (app.bug === "revoke-noop")
    return { op: "revoke", device: deviceIndex, devices: 0, invites: 0 };
  const [row] = await run(
    app.db.select().from(sqlite.agentCredentials).where(eq(sqlite.agentCredentials.id, device.id)),
  );
  if (!row) return { op: "revoke", device: deviceIndex, devices: 0, invites: 0 };
  const revoked: RevokedDevice = {
    id: row.id,
    userId: row.userId,
    fingerprint: row.fingerprint,
    revokedAt: row.revokedAt,
  };
  const store = deviceStoreSqlite(app.db);
  const cascade = await run(
    store.transaction((tx) => {
      const target: DeviceCascade =
        app.bug === "skip-revocation-cascade"
          ? {
              ...tx,
              revokeInvites: () => Effect.succeed([]),
              pairedDevices: () => Effect.succeed([]),
            }
          : tx;
      const revoker: DeviceRevoker<never> = {
        organisationId,
        memberId,
        audit: (fields) => tx.audit(app.member, fields).pipe(Effect.orDie),
      };
      return revokeDevicesWith(
        target,
        revoker,
        [revoked],
        () => "Revoked a device in the Tear model.",
        new Date(),
      );
    }, organisationId),
  );
  return { op: "revoke", device: deviceIndex, devices: cascade.devices, invites: cascade.invites };
}

const revoke = (app: App, action: Extract<Action, { op: "revoke" }>) =>
  revokeDevice(app, action.device);

/**
 * Mints a token, advances past its expiry, then verifies it. A verifier that ignores `exp` accepts
 * a token this model has already recorded as expired; the real one refuses it.
 */
async function verifyStale(
  app: App,
  action: Extract<Action, { op: "verifyStale" }>,
): Promise<Reply> {
  const device = app.devices[action.device] ?? null;
  const key = device ? keys[device.key] : undefined;
  if (!device || !key)
    return {
      op: "verify",
      device: action.device,
      jti: "missing",
      mode: "last",
      accepted: false,
      reason: "missing",
      fingerprint: null,
      expMs: 0,
      nowMs: app.dbNow,
    };
  const jti = `stale-${app.staleSeq}`;
  app.staleSeq += 1;
  const issuedAt = Math.floor(Date.now() / 1000);
  const expMs = (issuedAt + tokenLifetimeSeconds) * 1000;
  const token = await deviceToken(key, audience, {
    issuedAt,
    lifetime: tokenLifetimeSeconds,
    claims: { jti },
  });
  await advance(app, { op: "advance", ms: advanceMs });
  return checkDeviceToken(app, action.device, jti, "last", token, expMs);
}

/**
 * Advances twice, then issues and redeems a fresh invite. Both the SQLite clock and the policy
 * judge its lifetime from the real database clock, so a newly issued invite must still be valid;
 * subtracting the accumulated offset here would spend its lifetime twice.
 */
async function freshInvite(app: App): Promise<Reply> {
  // A concurrent round may draw this action twice; only the first may issue and redeem.
  if (app.freshStarted) return { op: "skipped", reason: "fresh invite already running" };
  app.freshStarted = true;
  await advance(app, { op: "advance", ms: advanceMs });
  await advance(app, { op: "advance", ms: advanceMs });
  const id = inviteUuid(app.nextId);
  const index = app.invites.length;
  app.nextId += 1;
  app.invites.push(null);
  const { token } = await run(
    app.db.transaction((tx) =>
      issueInviteWith(pairingInviteEditsSqlite(tx), {
        id,
        organisationId,
        userId: memberId,
        createdById: memberId,
        createdByCredentialId: null,
        now: new Date(app.dbNow + app.offsetMs),
        expiresAt: new Date(app.dbNow + inviteLifetimeMs),
      }),
    ),
  );
  app.invites[index] = { token, issuerDeviceId: null };
  const result = await run(
    Effect.result(
      redeemWith(redemptionStoreSqlite(app.db), settings, {
        invite: token,
        certificate: freshKey.certificate,
        label: "issued after two advances",
      }),
    ),
  );
  const paired = Result.isSuccess(result) ? result.success : undefined;
  if (!paired)
    return {
      op: "redeem",
      invite: index,
      key: freshKeyIndex,
      redeemed: false,
      reason: problemType(Result.isFailure(result) ? result.failure : undefined),
      fingerprint: null,
      deviceIndex: null,
    };
  const deviceIndex = app.devices.length;
  app.devices.push({
    id: paired.credentialId,
    fingerprint: freshKey.fingerprint,
    key: freshKeyIndex,
    invite: index,
  });
  return {
    op: "redeem",
    invite: index,
    key: freshKeyIndex,
    redeemed: true,
    reason: "redeemed",
    fingerprint: freshKey.fingerprint,
    deviceIndex,
  };
}

/** Moves the virtual clock, and ages pending invites the way the database's clock would. */
async function advance(app: App, action: Extract<Action, { op: "advance" }>): Promise<Reply> {
  app.offsetMs += action.ms;
  await run(
    app.db.$client`update pairing_invites
      set expires_at = expires_at - ${action.ms}
      where redeemed_at is null`,
  );
  await app.clock.advanceMs(action.ms);
  return { op: "advance", ms: action.ms };
}

/** The devices a revocation of `root` reaches through the invites it issued. */
function closure(
  root: string,
  devices: readonly DeviceSnapshot[],
  invites: readonly InviteSnapshot[],
): Set<string> {
  const reached = new Set([root]);
  const frontier = [root];
  while (frontier.length > 0) {
    const issuer = frontier.pop()!;
    for (const invite of invites) {
      if (invite.issuerFingerprint !== issuer) continue;
      for (const device of devices) {
        if (device.pairingInviteId !== invite.id || reached.has(device.fingerprint)) continue;
        reached.add(device.fingerprint);
        frontier.push(device.fingerprint);
      }
    }
  }
  return reached;
}

const byDevice = (snapshot: Snapshot, fingerprint: string) =>
  snapshot.devices.find((device) => device.fingerprint === fingerprint);

const activeDeviceChoices = (state: State, snapshot: Snapshot) =>
  state.devices.flatMap((device, index) => {
    const stored = device ? byDevice(snapshot, device.fingerprint) : undefined;
    return stored && !stored.revoked ? [index] : [];
  });

/** Recently seen devices, revoked or not, so verification keeps testing withdrawal. */
const recentDeviceChoices = (state: State) =>
  state.devices.flatMap((device, index) => (device ? [index] : [])).slice(-4);

export default test<Action, State, { api: typeof hostApp }>({
  id: "device-auth-revocation",
  maxSteps: 20,
  concurrency: 3,
  bug: "skip-revocation-cascade",
  hosts: { api: hostApp },
  state: () => ({
    invites: [],
    devices: [{ fingerprint: keys[0]!.fingerprint, invite: null }],
    redemptions: [],
    pairedKey: Array.from({ length: keyCount + 1 }, () => null),
    acceptances: [],
    revokes: [],
    freshTried: false,
  }),
  choices(w): Choice<Action>[] {
    const actions: Choice<Action>[] = [];
    const invites = w.state.invites
      .map((invite, index) => ({ invite, index }))
      .filter((entry): entry is { invite: InviteState; index: number } => entry.invite !== null)
      .slice(-3);
    const activeDevices = activeDeviceChoices(w.state, w.snapshots.api).slice(-4);
    const verifyDevices = recentDeviceChoices(w.state);

    actions.push(choice({ op: "issue", byMember: true, device: null }, 2));
    if (!w.state.freshTried) actions.push(choice({ op: "freshInvite" }));
    for (const device of activeDevices)
      actions.push(choice({ op: "issue", byMember: false, device }));
    for (const { index } of invites)
      for (let key = 0; key < keyCount; key += 1)
        actions.push(choice({ op: "redeem", invite: index, key }, 2));
    for (const device of verifyDevices) {
      for (const jti of ["j1", "j2"])
        actions.push(choice({ op: "verify", device, jti, mode: "fresh" }, 2));
      for (const jti of ["j1", "j2"])
        if (w.apps.api.tokens.has(`${device}:${jti}`))
          actions.push(choice({ op: "verify", device, jti, mode: "last" }, 2));
      actions.push(choice({ op: "verifyStale", device }, 2));
    }
    for (const device of activeDevices) actions.push(choice({ op: "revoke", device }));
    actions.push(choice({ op: "advance", ms: advanceMs }, 2));
    return actions;
  },
  act(w, action) {
    if (action.op === "freshInvite") w.state.freshTried = true;
    w.hosts.api.send(action);
  },
  reply(w, sent, reply) {
    const answer = reply as Reply;
    switch (answer.op) {
      case "issue": {
        if (!answer.issued || answer.index === null || answer.id === null) return;
        while (w.state.invites.length < answer.index) w.state.invites.push(null);
        w.state.invites[answer.index] = {
          id: answer.id,
          issuerDeviceId: answer.issuerDeviceId,
        };
        return;
      }
      case "redeem": {
        if (sent.action.op === "freshInvite")
          assert(
            answer.redeemed,
            "invite-issued-after-advances-redeems",
            `a fresh invite after two advances was refused: ${answer.reason}`,
          );
        if (!answer.redeemed || answer.fingerprint === null || answer.deviceIndex === null) return;
        assert(
          (w.state.redemptions[answer.invite] ?? 0) === 0,
          "invite-redeemed-once",
          `invite ${answer.invite} was redeemed twice`,
        );
        assert(
          (w.state.pairedKey[answer.key] ?? null) === null,
          "certificate-registered-once",
          `key ${answer.key} registered a second device`,
        );
        while (w.state.redemptions.length < answer.invite) w.state.redemptions.push(0);
        w.state.redemptions[answer.invite] = 1;
        w.state.pairedKey[answer.key] = answer.fingerprint;
        while (w.state.devices.length < answer.deviceIndex) w.state.devices.push(null);
        w.state.devices[answer.deviceIndex] = {
          fingerprint: answer.fingerprint,
          invite: answer.invite,
        };
        return;
      }
      case "verify": {
        if (!answer.accepted || answer.fingerprint === null) return;
        const acceptedJtis = w.state.acceptances
          .filter((acceptance) => acceptance.fingerprint === answer.fingerprint)
          .map((acceptance) => acceptance.jti);
        assert(
          !acceptedJtis.includes(answer.jti),
          "jti-accepted-once",
          `jti ${answer.jti} was accepted twice for ${answer.fingerprint}`,
        );
        assert(
          answer.expMs > answer.nowMs,
          "unexpired-token-accepted",
          `a token expiring at ${answer.expMs} was accepted at ${answer.nowMs}`,
        );
        w.state.acceptances.push({
          fingerprint: answer.fingerprint,
          jti: answer.jti,
          step: sent.step,
        });
        return;
      }
      case "revoke": {
        const device = w.state.devices[answer.device];
        if (device) w.state.revokes.push({ root: device.fingerprint, step: sent.step });
        return;
      }
      case "advance":
        return;
      case "skipped":
        return;
    }
  },
  check(w) {
    const snapshot = w.snapshots.api;
    const redeemedDevices = w.state.devices.filter(
      (device): device is DeviceState => device !== null,
    );
    assert(
      snapshot.devices.length === redeemedDevices.length,
      "every-redeemed-device-is-stored",
      `${snapshot.devices.length} devices stored for ${redeemedDevices.length} successes`,
    );

    for (const invite of snapshot.invites) {
      const paired = snapshot.devices.filter(
        (device) => device.pairingInviteId === invite.id,
      ).length;
      assert(
        paired <= 1,
        "invite-pairs-at-most-one-device",
        `invite ${invite.id} paired ${paired} devices`,
      );
      assert(
        paired === (invite.redeemed ? 1 : 0),
        "redeemed-invite-pairs-exactly-one-device",
        `invite ${invite.id} is ${invite.redeemed ? "redeemed" : "unredeemed"} with ${paired} devices`,
      );
    }

    const active = snapshot.devices.filter((device) => !device.revoked);
    assert(
      new Set(active.map((device) => device.fingerprint)).size === active.length,
      "active-certificates-are-unique",
    );

    for (const device of snapshot.devices.filter((row) => row.revoked)) {
      for (const invite of snapshot.invites.filter(
        (row) => row.issuerFingerprint === device.fingerprint,
      )) {
        if (!invite.redeemed)
          assert(
            invite.revoked,
            "pending-invite-of-revoked-device-revoked",
            `invite ${invite.id} stayed pending after device ${device.fingerprint} was revoked`,
          );
        for (const child of snapshot.devices.filter((row) => row.pairingInviteId === invite.id))
          assert(
            child.revoked,
            "descendant-of-revoked-device-revoked",
            `device ${child.fingerprint} survived the revocation of ${device.fingerprint}`,
          );
      }
    }

    for (const event of w.state.revokes)
      assert(
        byDevice(snapshot, event.root)?.revoked === true,
        "revoke-marked-target",
        `revoke of ${event.root} returned without marking it revoked`,
      );

    const revokedAt = new Map<string, number>();
    for (const event of w.state.revokes)
      for (const fingerprint of closure(event.root, snapshot.devices, snapshot.invites))
        revokedAt.set(fingerprint, Math.min(revokedAt.get(fingerprint) ?? event.step, event.step));
    for (const acceptance of w.state.acceptances) {
      const step = revokedAt.get(acceptance.fingerprint);
      if (step !== undefined)
        assert(
          acceptance.step <= step,
          "revoked-device-token-refused",
          `${acceptance.fingerprint} accepted a token at step ${acceptance.step}, revoked at step ${step}`,
        );
    }

    const recorded = new Set(snapshot.tokenIds.map((row) => `${row.fingerprint}:${row.jti}`));
    for (const acceptance of w.state.acceptances)
      assert(
        recorded.has(`${acceptance.fingerprint}:${acceptance.jti}`),
        "accepted-jti-is-recorded",
        `${acceptance.fingerprint}:${acceptance.jti} was accepted but not recorded`,
      );
  },
});
