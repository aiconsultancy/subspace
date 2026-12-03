import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Context, Effect, Exit, Layer, Redacted, Result, Scope } from "effect";
import { type AgentKey, agentKey } from "./certificates";
import type { Provider } from "../src/config";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import type { Coordinator } from "../src/headscale";
import { problemTypes } from "../src/problems";
import * as postgres from "../src/schema";
import type { PairingInviteEdits } from "../src/stores/pairing-invite-ops/contract";
import { pairingInviteEditsPostgres } from "../src/stores/pairing-invite-ops/postgres";
import {
  type InviteValues,
  insertPairedPersonWith,
  issueInviteWith,
} from "../src/stores/pairing-invite-ops/policy";
import { mintPairingInvite } from "../src/stores/pairing-invite-ops/protocol";
import { pairingInviteEditsSqlite } from "../src/stores/pairing-invite-ops/sqlite";
import type { RedemptionStore } from "../src/stores/pairing-redemption/contract";
import { redemptionStorePostgres } from "../src/stores/pairing-redemption/postgres";
import { type RedemptionSettings, redeemWith } from "../src/stores/pairing-redemption/policy";
import { redemptionStoreSqlite } from "../src/stores/pairing-redemption/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * Device redemption on a migrated SQLite file and a freshly migrated PostgreSQL database. Each
 * case uses its own organisation, with fictional people and generated keys, and each redemption
 * runs through the shared policy with the backend's store.
 */

type Admin = {
  readonly organisation: (row: { id: string; provider: Provider }) => Effect.Effect<void, unknown>;
  readonly device: (row: DeviceSeed) => Effect.Effect<void, unknown>;
  readonly invite: (row: InviteSeed) => Effect.Effect<void, unknown>;
  readonly updateInvite: (id: string, patch: InvitePatch) => Effect.Effect<void, unknown>;
  readonly updateMember: (id: string, patch: MemberPatch) => Effect.Effect<void, unknown>;
  readonly revokeDevice: (id: string, at: Date) => Effect.Effect<void, unknown>;
  readonly inviteRecord: (id: string) => Effect.Effect<InviteRecord | undefined, unknown>;
  readonly credentialsFor: (inviteId: string) => Effect.Effect<readonly Credential[], unknown>;
  /** The audit rows naming an entity, with their text (summary and changes) for leak checks. */
  readonly auditFor: (entityId: string) => Effect.Effect<readonly AuditRecord[], unknown>;
};
type Backend = {
  readonly store: RedemptionStore;
  readonly edits: <A>(
    work: (edits: PairingInviteEdits) => Effect.Effect<A, unknown>,
  ) => Effect.Effect<A, unknown>;
  readonly admin: Admin;
  readonly close: () => Promise<void>;
};
type DeviceSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly fingerprint: string;
  readonly algorithm: "EdDSA";
  readonly certificate: string;
  readonly publicKey: string;
  readonly scopes: ("api" | "irc")[];
  readonly revokedAt?: Date | null;
};
type InviteSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly revokedAt?: Date | null;
  readonly redeemedAt?: Date | null;
  readonly headscaleKeyId?: string | null;
  readonly headscaleCoordinator?: string | null;
};
type InvitePatch = {
  readonly headscaleKeyId?: string | null;
  readonly revokedAt?: Date | null;
};
type MemberPatch = {
  readonly active?: boolean;
  readonly role?: "admin" | "member";
  readonly tokenRole?: "admin" | "member" | null;
};
type InviteRecord = { readonly redeemedAt: Date | null; readonly revokedAt: Date | null };
type Credential = { readonly id: string; readonly fingerprint: string };
type AuditRecord = { readonly action: string; readonly text: string };

const day = 86_400_000;
const adminRole = "Subspace.Admin";

const settings = (overrides: Partial<RedemptionSettings> = {}): RedemptionSettings => ({
  providers: new Set<Provider>(["pairing", "workos", "entra"]),
  workosSignInDisabled: false,
  entraAdminRole: null,
  headscale: null,
  ...overrides,
});

/** The problem type a redemption ended with, or `redeemed`. */
const outcomeOf = (effect: Effect.Effect<unknown, unknown>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isSuccess(result)
      ? "redeemed"
      : ((result.failure as { readonly type?: string }).type ?? "error"),
  );

const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const db = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return {
    store: redemptionStoreSqlite(db),
    edits: (work) => db.transaction((tx) => work(pairingInviteEditsSqlite(tx))),
    admin: sqliteAdmin(db),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
}

function sqliteAdmin(db: SqliteDatabase): Admin {
  return {
    organisation: (row) =>
      db
        .insert(sqlite.organisations)
        .values({ ...row, externalId: randomUUID() })
        .pipe(Effect.asVoid),
    device: (row) => db.insert(sqlite.agentCredentials).values(row).pipe(Effect.asVoid),
    invite: (row) => db.insert(sqlite.pairingInvites).values(row).pipe(Effect.asVoid),
    updateInvite: (id, patch) =>
      db
        .update(sqlite.pairingInvites)
        .set(patch)
        .where(eq(sqlite.pairingInvites.id, id))
        .pipe(Effect.asVoid),
    updateMember: (id, patch) =>
      db.update(sqlite.users).set(patch).where(eq(sqlite.users.id, id)).pipe(Effect.asVoid),
    revokeDevice: (id, at) =>
      db
        .update(sqlite.agentCredentials)
        .set({ revokedAt: at })
        .where(eq(sqlite.agentCredentials.id, id))
        .pipe(Effect.asVoid),
    inviteRecord: (id) =>
      db
        .select({
          redeemedAt: sqlite.pairingInvites.redeemedAt,
          revokedAt: sqlite.pairingInvites.revokedAt,
        })
        .from(sqlite.pairingInvites)
        .where(eq(sqlite.pairingInvites.id, id))
        .pipe(Effect.map(([row]) => row)),
    credentialsFor: (inviteId) =>
      db
        .select({
          id: sqlite.agentCredentials.id,
          fingerprint: sqlite.agentCredentials.fingerprint,
        })
        .from(sqlite.agentCredentials)
        .where(eq(sqlite.agentCredentials.pairingInviteId, inviteId)),
    auditFor: (entityId) =>
      db
        .select({
          action: sqlite.auditLogs.action,
          summary: sqlite.auditLogs.summary,
          changes: sqlite.auditLogs.changes,
        })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.entityId, entityId))
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              action: row.action,
              text: JSON.stringify({ summary: row.summary, changes: row.changes }),
            })),
          ),
        ),
  };
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("pairing_redemption");
  const scope = await Effect.runPromise(Scope.make());
  const services = await Effect.runPromise(
    Layer.buildWithScope(databaseLayer(database.url, 4), scope),
  );
  const db = Context.get(services, Database);
  return {
    store: redemptionStorePostgres(db),
    edits: (work) => db.transaction((tx) => work(pairingInviteEditsPostgres(tx))),
    admin: postgresAdmin(db),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await database.drop();
    },
  };
}

function postgresAdmin(db: (typeof Database)["Service"]): Admin {
  return {
    organisation: (row) =>
      db
        .insert(postgres.organisations)
        .values({ ...row, externalId: randomUUID() })
        .pipe(Effect.asVoid),
    device: (row) => db.insert(postgres.agentCredentials).values(row).pipe(Effect.asVoid),
    invite: (row) => db.insert(postgres.pairingInvites).values(row).pipe(Effect.asVoid),
    updateInvite: (id, patch) =>
      db
        .update(postgres.pairingInvites)
        .set(patch)
        .where(eq(postgres.pairingInvites.id, id))
        .pipe(Effect.asVoid),
    updateMember: (id, patch) =>
      db.update(postgres.users).set(patch).where(eq(postgres.users.id, id)).pipe(Effect.asVoid),
    revokeDevice: (id, at) =>
      db
        .update(postgres.agentCredentials)
        .set({ revokedAt: at })
        .where(eq(postgres.agentCredentials.id, id))
        .pipe(Effect.asVoid),
    inviteRecord: (id) =>
      Effect.map(
        db
          .select({
            redeemedAt: postgres.pairingInvites.redeemedAt,
            revokedAt: postgres.pairingInvites.revokedAt,
          })
          .from(postgres.pairingInvites)
          .where(eq(postgres.pairingInvites.id, id)),
        ([row]) => row,
      ),
    credentialsFor: (inviteId) =>
      db
        .select({
          id: postgres.agentCredentials.id,
          fingerprint: postgres.agentCredentials.fingerprint,
        })
        .from(postgres.agentCredentials)
        .where(eq(postgres.agentCredentials.pairingInviteId, inviteId)),
    auditFor: (entityId) =>
      Effect.map(
        db
          .select({
            action: postgres.auditLogs.action,
            summary: postgres.auditLogs.summary,
            changes: postgres.auditLogs.changes,
          })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.entityId, entityId)),
        (rows) =>
          rows.map((row) => ({
            action: row.action,
            text: JSON.stringify({ summary: row.summary, changes: row.changes }),
          })),
      ),
  };
}

/** A one-shot latch: `opened` resolves once `open` has been called. */
function latch() {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * A fictional Headscale coordinator on loopback. It records each request path, announces the
 * first one on `arrived`, and answers with `answer`.
 */
function coordinatorStub(answer: () => Promise<Response>) {
  const calls: string[] = [];
  const arrived = latch();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      calls.push(new URL(request.url).pathname);
      arrived.open();
      return answer();
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    calls,
    arrived: arrived.opened,
    stop: () => server.stop(true),
  };
}

const enrolledNodes = (keyId: string) =>
  Response.json({ nodes: [{ id: "9", preAuthKey: { id: keyId } }] });

const coordinatorFor = (url: string, organisationId: string): Coordinator => ({
  url,
  key: Redacted.make("example coordinator credential"),
  user: "workstation",
  organisationId,
});

/**
 * Lets a held coordinator answer, then waits for the redemption it held, so that no transaction
 * outlives its case, whether the case passed or failed.
 */
const releaseHeld = (
  answer: { readonly open: () => void },
  coordinator: { readonly stop: () => void },
  redeeming: () => Promise<unknown>,
) =>
  Effect.promise(async () => {
    answer.open();
    await redeeming().catch(() => undefined);
    coordinator.stop();
  });

function cases(open: () => Promise<Backend>) {
  let b: Backend;
  beforeAll(async () => {
    b = await open();
  });
  afterAll(async () => {
    await b?.close();
  });

  const fresh = () => {
    const id = randomUUID();
    return Effect.map(b.admin.organisation({ id, provider: "pairing" }), () => id);
  };

  const person = (organisationId: string, role: "admin" | "member" = "member", name = "Ada") =>
    Effect.map(
      b.edits((edits) =>
        insertPairedPersonWith(edits, {
          organisationId,
          displayName: name,
          email: null,
          role,
          reserved: new Set(),
          summary: "Registered for pairing.",
        }),
      ),
      ({ member }) => member,
    );

  const issue = (organisationId: string, userId: string, extra: Partial<InviteValues> = {}) =>
    b.edits((edits) =>
      issueInviteWith(edits, { organisationId, userId, lifetime: 3600, ...extra }),
    );

  const device = (organisationId: string, userId: string, revokedAt: Date | null = null) => {
    const row: DeviceSeed = {
      id: randomUUID(),
      organisationId,
      userId,
      fingerprint: agentKey().fingerprint,
      algorithm: "EdDSA",
      certificate: `certificate-${randomUUID()}`,
      publicKey: `public-key-${randomUUID()}`,
      scopes: ["api"],
      revokedAt,
    };
    return Effect.map(b.admin.device(row), () => row.id);
  };

  const redeem = (
    token: string,
    key: AgentKey,
    options: {
      readonly settings?: RedemptionSettings;
      readonly store?: RedemptionStore;
      readonly label?: string;
    } = {},
  ) =>
    redeemWith(options.store ?? b.store, options.settings ?? settings(), {
      invite: token,
      certificate: key.certificate,
      label: options.label ?? null,
    });

  const credentialCount = (inviteId: string) =>
    Effect.map(b.admin.credentialsFor(inviteId), (rows) => rows.length);

  /** An invite issued with the enrolment key `keyId` on the coordinator at `url`. */
  const networked = (
    organisationId: string,
    userId: string,
    url: string,
    extra: Partial<InviteSeed> = {},
  ) => {
    const id = randomUUID();
    const minted = mintPairingInvite(id);
    return Effect.map(
      b.admin.invite({
        id,
        organisationId,
        userId,
        tokenHash: minted.hash,
        expiresAt: new Date(Date.now() + day),
        headscaleKeyId: "7",
        headscaleCoordinator: url,
        ...extra,
      }),
      () => ({ id, token: minted.token }),
    );
  };

  /** Writes that wait behind a held transaction fail here, rather than hanging the case. */
  const promptly = <A>(effect: Effect.Effect<A, unknown>) =>
    effect.pipe(Effect.timeout("2 seconds"));

  test("a redemption registers the device, spends the invite and audits both rows", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const { invite, token } = yield* issue(organisationId, member.id);
        const key = agentKey();
        const paired = yield* redeem(token, key, { label: "Workstation" });
        expect(paired).toEqual({
          memberId: member.id,
          organisationId,
          credentialId: expect.any(String),
          fingerprint: key.fingerprint,
        });
        expect(yield* b.admin.credentialsFor(invite.id)).toEqual([
          { id: paired.credentialId, fingerprint: key.fingerprint },
        ]);
        expect(yield* b.admin.inviteRecord(invite.id)).toMatchObject({
          redeemedAt: expect.any(Date),
          revokedAt: null,
        });
        const deviceRows = yield* b.admin.auditFor(paired.credentialId);
        expect(deviceRows.map((row) => row.action)).toEqual(["deviceCredentialAdded"]);
        const inviteRows = yield* b.admin.auditFor(invite.id);
        expect(inviteRows.map((row) => row.action)).toEqual(["pairingInviteRedeemed"]);
        for (const row of [...deviceRows, ...inviteRows]) expect(row.text).not.toContain(token);
      }),
    ));

  test("concurrent redemptions of one invite leave exactly one winner", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const { invite, token } = yield* issue(organisationId, member.id);
        const keys = Array.from({ length: 8 }, () => agentKey());
        const outcomes = yield* Effect.all(
          keys.map((key) => outcomeOf(redeem(token, key))),
          { concurrency: "unbounded" },
        );
        expect(outcomes.filter((outcome) => outcome === "redeemed")).toHaveLength(1);
        expect(
          outcomes.filter((outcome) => outcome === problemTypes.pairingInviteUnusable),
        ).toHaveLength(7);
        expect(yield* credentialCount(invite.id)).toBe(1);
      }),
    ));

  test("a used invite is refused for every retry, and a retry registers nothing", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const { invite, token } = yield* issue(organisationId, member.id);
        const key = agentKey();
        expect(yield* outcomeOf(redeem(token, key))).toBe("redeemed");
        for (const retry of [key, agentKey()]) {
          expect(yield* outcomeOf(redeem(token, retry))).toBe(problemTypes.pairingInviteUnusable);
        }
        expect(yield* credentialCount(invite.id)).toBe(1);
        expect((yield* b.admin.auditFor(invite.id)).map((row) => row.action)).toEqual([
          "pairingInviteRedeemed",
        ]);
      }),
    ));

  test("a forged, malformed, expired or revoked invite is refused alike and stays unspent", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const { invite, token } = yield* issue(organisationId, member.id);
        const forged = mintPairingInvite(invite.id).token;
        const expiredId = randomUUID();
        const expired = mintPairingInvite(expiredId);
        yield* b.admin.invite({
          id: expiredId,
          organisationId,
          userId: member.id,
          tokenHash: expired.hash,
          expiresAt: new Date(Date.now() - day),
        });
        const revokedId = randomUUID();
        const revoked = mintPairingInvite(revokedId);
        yield* b.admin.invite({
          id: revokedId,
          organisationId,
          userId: member.id,
          tokenHash: revoked.hash,
          expiresAt: new Date(Date.now() + day),
          revokedAt: new Date(),
        });
        for (const candidate of ["spair1.not-an-invite", forged, expired.token, revoked.token]) {
          expect(yield* outcomeOf(redeem(candidate, agentKey()))).toBe(
            problemTypes.pairingInviteUnusable,
          );
        }
        expect(yield* b.admin.inviteRecord(invite.id)).toMatchObject({ redeemedAt: null });
        expect(yield* outcomeOf(redeem(token, agentKey()))).toBe("redeemed");
      }),
    ));

  test("a deactivated person, or an organisation this deployment does not serve, is refused", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const inactive = yield* person(organisationId, "member", "Bea");
        const inactiveInvite = yield* issue(organisationId, inactive.id);
        yield* b.admin.updateMember(inactive.id, { active: false });
        expect(yield* outcomeOf(redeem(inactiveInvite.token, agentKey()))).toBe(
          problemTypes.pairingInviteUnusable,
        );

        const member = yield* person(organisationId, "member", "Cy");
        const { token } = yield* issue(organisationId, member.id);
        const unserved = settings({ providers: new Set<Provider>(["workos"]) });
        expect(yield* outcomeOf(redeem(token, agentKey(), { settings: unserved }))).toBe(
          problemTypes.pairingInviteUnusable,
        );
        expect(yield* outcomeOf(redeem(token, agentKey()))).toBe("redeemed");
      }),
    ));

  test("an invite is refused when its issuer no longer holds the authority it recorded", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const ada = yield* person(organisationId, "admin", "Ada");
        const adaDevice = yield* device(organisationId, ada.id);
        const cases: [
          authority: "provisioned" | "entraAppRole",
          tokenRole: "admin" | "member" | null,
          role: "admin" | "member",
          entraAdminRole: string | null,
          expected: string,
        ][] = [
          ["provisioned", null, "admin", null, "redeemed"],
          ["provisioned", null, "member", null, problemTypes.pairingInviteUnusable],
          ["provisioned", "member", "admin", adminRole, problemTypes.pairingInviteUnusable],
          ["entraAppRole", "admin", "member", adminRole, "redeemed"],
          ["entraAppRole", "admin", "admin", null, problemTypes.pairingInviteUnusable],
        ];
        for (const [issuerAuthority, tokenRole, role, entraAdminRole, expected] of cases) {
          yield* b.admin.updateMember(ada.id, { role, tokenRole });
          const target = yield* person(organisationId, "member", "Bea");
          const { token } = yield* issue(organisationId, target.id, {
            createdById: ada.id,
            createdByCredentialId: adaDevice,
            issuerAuthority,
          });
          expect(
            yield* outcomeOf(redeem(token, agentKey(), { settings: settings({ entraAdminRole }) })),
          ).toBe(expected);
        }
      }),
    ));

  test("an invite is refused once the device that issued it is revoked", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const ada = yield* person(organisationId, "admin", "Ada");
        const adaDevice = yield* device(organisationId, ada.id);
        const target = yield* person(organisationId, "member", "Bea");
        const { token } = yield* issue(organisationId, target.id, {
          createdById: ada.id,
          createdByCredentialId: adaDevice,
          issuerAuthority: "provisioned",
        });
        yield* b.admin.revokeDevice(adaDevice, new Date());
        expect(yield* outcomeOf(redeem(token, agentKey()))).toBe(
          problemTypes.pairingInviteUnusable,
        );
      }),
    ));

  test("a certificate already registered or revoked is a credential conflict, and spends nothing", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const other = yield* person(organisationId, "member", "Other");
        const { invite, token } = yield* issue(organisationId, member.id);

        const active = agentKey();
        yield* b.admin.device({
          id: randomUUID(),
          organisationId,
          userId: other.id,
          fingerprint: active.fingerprint,
          algorithm: "EdDSA",
          certificate: active.certificate,
          publicKey: "public-key-active",
          scopes: ["api"],
        });
        expect(yield* outcomeOf(redeem(token, active))).toBe(problemTypes.credentialConflict);

        const revoked = agentKey();
        yield* b.admin.device({
          id: randomUUID(),
          organisationId,
          userId: other.id,
          fingerprint: revoked.fingerprint,
          algorithm: "EdDSA",
          certificate: revoked.certificate,
          publicKey: "public-key-revoked",
          scopes: ["api"],
          revokedAt: new Date(),
        });
        expect(yield* outcomeOf(redeem(token, revoked))).toBe(problemTypes.credentialConflict);

        expect(yield* b.admin.inviteRecord(invite.id)).toMatchObject({ redeemedAt: null });
        expect(yield* credentialCount(invite.id)).toBe(0);
        expect(yield* outcomeOf(redeem(token, agentKey()))).toBe("redeemed");
      }),
    ));

  test("a failure after the writes rolls back the device, the spent invite and the audit", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const { invite, token } = yield* issue(organisationId, member.id);
        const failing: RedemptionStore = {
          ...b.store,
          transaction: (organisation, work) =>
            b.store.transaction(organisation, (tx) =>
              work({
                ...tx,
                audit: (actor, fields) =>
                  fields.action === "pairingInviteRedeemed"
                    ? Effect.die(new Error("forced rollback"))
                    : tx.audit(actor, fields),
              }),
            ),
        };
        const exit = yield* Effect.exit(redeem(token, agentKey(), { store: failing }));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* credentialCount(invite.id)).toBe(0);
        expect(yield* b.admin.inviteRecord(invite.id)).toMatchObject({ redeemedAt: null });
        expect(yield* b.admin.auditFor(invite.id)).toEqual([]);
        expect(yield* outcomeOf(redeem(token, agentKey()))).toBe("redeemed");
      }),
    ));

  test("the coordinator is asked outside the transaction, so an unrelated read is not held behind it", () => {
    const answer = latch();
    const coordinator = coordinatorStub(async () => {
      await answer.opened;
      return enrolledNodes("7");
    });
    let settled: Promise<unknown> = Promise.resolve();
    return run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const unrelated = yield* issue(organisationId, member.id);
        const { token } = yield* networked(organisationId, member.id, coordinator.url);
        settled = run(
          redeem(token, agentKey(), {
            settings: settings({ headscale: coordinatorFor(coordinator.url, organisationId) }),
          }),
        );
        yield* promptly(Effect.promise(() => coordinator.arrived));
        const read = yield* Effect.result(promptly(b.admin.inviteRecord(unrelated.invite.id)));
        expect(Result.isSuccess(read)).toBe(true);
        answer.open();
        expect(yield* Effect.promise(() => settled)).toMatchObject({ memberId: member.id });
      }).pipe(Effect.ensuring(releaseHeld(answer, coordinator, () => settled))),
    );
  });

  test("an invite whose enrolment key changes while the coordinator answers is refused, and spends nothing", () => {
    const answer = latch();
    const coordinator = coordinatorStub(async () => {
      await answer.opened;
      return enrolledNodes("7");
    });
    let settled: Promise<unknown> = Promise.resolve();
    return run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const { id, token } = yield* networked(organisationId, member.id, coordinator.url);
        settled = run(
          outcomeOf(
            redeem(token, agentKey(), {
              settings: settings({ headscale: coordinatorFor(coordinator.url, organisationId) }),
            }),
          ),
        );
        yield* promptly(Effect.promise(() => coordinator.arrived));
        yield* promptly(b.admin.updateInvite(id, { headscaleKeyId: "8" }));
        answer.open();
        expect(yield* Effect.promise(() => settled)).toBe(problemTypes.pairingInviteUnusable);
        expect(yield* credentialCount(id)).toBe(0);
        expect(yield* b.admin.inviteRecord(id)).toMatchObject({ redeemedAt: null });
      }).pipe(Effect.ensuring(releaseHeld(answer, coordinator, () => settled))),
    );
  });

  test("an invite revoked while the coordinator answers is refused, and spends nothing", () => {
    const answer = latch();
    const coordinator = coordinatorStub(async () => {
      await answer.opened;
      return enrolledNodes("7");
    });
    let settled: Promise<unknown> = Promise.resolve();
    return run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const { id, token } = yield* networked(organisationId, member.id, coordinator.url);
        settled = run(
          outcomeOf(
            redeem(token, agentKey(), {
              settings: settings({ headscale: coordinatorFor(coordinator.url, organisationId) }),
            }),
          ),
        );
        yield* promptly(Effect.promise(() => coordinator.arrived));
        yield* promptly(b.admin.updateInvite(id, { revokedAt: new Date() }));
        answer.open();
        expect(yield* Effect.promise(() => settled)).toBe(problemTypes.pairingInviteUnusable);
        expect(yield* credentialCount(id)).toBe(0);
        expect(yield* b.admin.inviteRecord(id)).toMatchObject({
          redeemedAt: null,
          revokedAt: expect.any(Date),
        });
      }).pipe(Effect.ensuring(releaseHeld(answer, coordinator, () => settled))),
    );
  });

  test("a key the coordinator has not used refuses the invite, which pairs once the key is used", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        let nodes: unknown[] = [];
        const coordinator = coordinatorStub(async () => Response.json({ nodes }));
        try {
          const { id, token } = yield* networked(organisationId, member.id, coordinator.url);
          const withNetwork = settings({
            headscale: coordinatorFor(coordinator.url, organisationId),
          });
          expect(yield* outcomeOf(redeem(token, agentKey(), { settings: withNetwork }))).toBe(
            problemTypes.pairingInviteUnusable,
          );
          expect(yield* b.admin.inviteRecord(id)).toMatchObject({ redeemedAt: null });
          nodes = [{ id: "9", preAuthKey: { id: "7" } }];
          expect(yield* outcomeOf(redeem(token, agentKey(), { settings: withNetwork }))).toBe(
            "redeemed",
          );
        } finally {
          coordinator.stop();
        }
      }),
    ));

  test("a coordinator that fails refuses the invite with 503, and spends nothing", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const coordinator = coordinatorStub(async () => new Response("down", { status: 500 }));
        try {
          const { id, token } = yield* networked(organisationId, member.id, coordinator.url);
          const result = yield* Effect.result(
            redeem(token, agentKey(), {
              settings: settings({ headscale: coordinatorFor(coordinator.url, organisationId) }),
            }),
          );
          expect(Result.isFailure(result) ? result.failure : undefined).toMatchObject({
            status: 503,
          });
          expect(yield* credentialCount(id)).toBe(0);
          expect(yield* b.admin.inviteRecord(id)).toMatchObject({ redeemedAt: null });
        } finally {
          coordinator.stop();
        }
      }),
    ));

  test("a spent or revoked invite is refused without asking the coordinator", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* person(organisationId);
        const coordinator = coordinatorStub(async () => enrolledNodes("7"));
        try {
          const withNetwork = settings({
            headscale: coordinatorFor(coordinator.url, organisationId),
          });
          const spent = yield* networked(organisationId, member.id, coordinator.url, {
            redeemedAt: new Date(),
          });
          const revoked = yield* networked(organisationId, member.id, coordinator.url, {
            revokedAt: new Date(),
          });
          for (const { token } of [spent, revoked]) {
            expect(yield* outcomeOf(redeem(token, agentKey(), { settings: withNetwork }))).toBe(
              problemTypes.pairingInviteUnusable,
            );
          }
          expect(coordinator.calls).toEqual([]);
        } finally {
          coordinator.stop();
        }
      }),
    ));
}

describe("pairing redemption on SQLite", () => cases(sqliteBackend));

describe.skipIf(!testDatabase)("pairing redemption on PostgreSQL", () => cases(postgresBackend));
