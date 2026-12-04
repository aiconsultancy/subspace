import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { Context, Effect, Exit, Layer, Result, Scope } from "effect";
import type { CredentialScope } from "../src/agent-keys";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { newEnrolmentGrant } from "../src/enrolment";
import * as postgres from "../src/schema";
import type { NewTokenRow } from "../src/stores/enrolment-tokens/contract";
import type { EnrolmentRedemptionStore } from "../src/stores/enrolment-redemption/contract";
import { enrolmentRedemptionStorePostgres } from "../src/stores/enrolment-redemption/postgres";
import {
  checkEnrolmentWith,
  type EnrolmentRequest,
  enrolWith,
} from "../src/stores/enrolment-redemption/policy";
import { enrolmentRedemptionStoreSqlite } from "../src/stores/enrolment-redemption/sqlite";
import { type AgentKey, agentKey } from "./certificates";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * Fleet enrolment on a migrated SQLite file and a freshly migrated PostgreSQL database. Each case
 * uses its own organisation, grants and fictional officers, and runs the shared policy with the
 * backend's store. Keys are generated per case.
 */

type Ids = {
  readonly organisation: string;
  readonly admin: string;
  readonly alpha: string;
  readonly bravo: string;
};
type Grant = {
  readonly tokenId: string;
  readonly organisationId: string;
  readonly fleetId: string;
};
type UserSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role: "admin" | "member";
};
type FleetSeed = { readonly id: string; readonly organisationId: string; readonly slug: string };
type CredentialSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly fingerprint: string;
  readonly certificate: string;
  readonly publicKey: string;
  readonly scopes: CredentialScope[];
  readonly revokedAt: Date | null;
};
type AgentState = {
  readonly id: string;
  readonly displayName: string;
  readonly agentRank: string | null;
  readonly agentFleetId: string | null;
  readonly agentShip: string | null;
  readonly active: boolean;
};
type CredentialState = {
  readonly id: string;
  readonly userId: string;
  readonly fingerprint: string;
  readonly scopes: string[];
  readonly enrolmentTokenId: string | null;
  readonly revokedAt: Date | null;
};
type AuditState = {
  readonly action: string;
  readonly organisationId: string;
  readonly entityId: string | null;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly actorDisplayName: string | null;
  readonly changes: Record<string, unknown>;
};
type TokenState = { readonly uses: number; readonly revokedAt: Date | null };
type Admin = {
  readonly seedOrganisation: (id: string) => Effect.Effect<void, unknown>;
  readonly seedUser: (row: UserSeed) => Effect.Effect<void, unknown>;
  readonly seedFleet: (row: FleetSeed) => Effect.Effect<void, unknown>;
  readonly seedToken: (row: NewTokenRow) => Effect.Effect<void, unknown>;
  readonly seedCredential: (row: CredentialSeed) => Effect.Effect<void, unknown>;
  readonly setActive: (userId: string, active: boolean) => Effect.Effect<void, unknown>;
  readonly tokenState: (tokenId: string) => Effect.Effect<TokenState | undefined, unknown>;
  readonly agents: (organisationId: string) => Effect.Effect<readonly AgentState[], unknown>;
  readonly ships: (fleetId: string) => Effect.Effect<readonly string[], unknown>;
  readonly credentials: (
    organisationId: string,
  ) => Effect.Effect<readonly CredentialState[], unknown>;
  readonly audits: (organisationId: string) => Effect.Effect<readonly AuditState[], unknown>;
  readonly foreignKeyViolations?: () => Effect.Effect<number, unknown>;
};
type Backend = {
  readonly store: EnrolmentRedemptionStore;
  readonly admin: Admin;
  readonly close: () => Promise<void>;
};

const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const db = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return {
    store: enrolmentRedemptionStoreSqlite(db),
    admin: sqliteAdmin(db),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
}

function sqliteAdmin(db: SqliteDatabase): Admin {
  return {
    seedOrganisation: (id) =>
      db
        .insert(sqlite.organisations)
        .values({ id, provider: "dev", externalId: randomUUID() })
        .pipe(Effect.asVoid),
    seedUser: (row) => db.insert(sqlite.users).values(row).pipe(Effect.asVoid),
    seedFleet: (row) =>
      db
        .insert(sqlite.fleets)
        .values({ ...row, name: row.slug, version: 1 })
        .pipe(Effect.asVoid),
    seedToken: (row) => db.insert(sqlite.enrolmentTokens).values(row).pipe(Effect.asVoid),
    seedCredential: (row) =>
      db
        .insert(sqlite.agentCredentials)
        .values({ ...row, algorithm: "EdDSA" })
        .pipe(Effect.asVoid),
    setActive: (userId, active) =>
      db
        .update(sqlite.users)
        .set({ active })
        .where(eq(sqlite.users.id, userId))
        .pipe(Effect.asVoid),
    tokenState: (tokenId) =>
      db
        .select({ uses: sqlite.enrolmentTokens.uses, revokedAt: sqlite.enrolmentTokens.revokedAt })
        .from(sqlite.enrolmentTokens)
        .where(eq(sqlite.enrolmentTokens.id, tokenId))
        .pipe(Effect.map(([row]) => row)),
    agents: (organisationId) =>
      db
        .select({
          id: sqlite.users.id,
          displayName: sqlite.users.displayName,
          agentRank: sqlite.users.agentRank,
          agentFleetId: sqlite.users.agentFleetId,
          agentShip: sqlite.users.agentShip,
          active: sqlite.users.active,
        })
        .from(sqlite.users)
        .where(
          and(eq(sqlite.users.organisationId, organisationId), isNotNull(sqlite.users.agentRank)),
        )
        .orderBy(asc(sqlite.users.displayName)),
    ships: (fleetId) =>
      db
        .select({ name: sqlite.ships.name })
        .from(sqlite.ships)
        .where(eq(sqlite.ships.fleetId, fleetId))
        .pipe(Effect.map((rows) => rows.map((row) => row.name).sort())),
    credentials: (organisationId) =>
      db
        .select({
          id: sqlite.agentCredentials.id,
          userId: sqlite.agentCredentials.userId,
          fingerprint: sqlite.agentCredentials.fingerprint,
          scopes: sqlite.agentCredentials.scopes,
          enrolmentTokenId: sqlite.agentCredentials.enrolmentTokenId,
          revokedAt: sqlite.agentCredentials.revokedAt,
        })
        .from(sqlite.agentCredentials)
        .where(eq(sqlite.agentCredentials.organisationId, organisationId))
        .orderBy(asc(sqlite.agentCredentials.id)),
    audits: (organisationId) =>
      db
        .select({
          action: sqlite.auditLogs.action,
          organisationId: sqlite.auditLogs.organisationId,
          entityId: sqlite.auditLogs.entityId,
          actorType: sqlite.auditLogs.actorType,
          actorId: sqlite.auditLogs.actorId,
          actorDisplayName: sqlite.auditLogs.actorDisplayName,
          changes: sqlite.auditLogs.changes,
        })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.organisationId, organisationId))
        .orderBy(asc(sqlite.auditLogs.action), asc(sqlite.auditLogs.entityId)),
    foreignKeyViolations: () =>
      Effect.map(db.$client.unsafe("PRAGMA foreign_key_check"), (rows) => rows.length),
  };
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("enrolment_redemption");
  const scope = await Effect.runPromise(Scope.make());
  const services = await Effect.runPromise(
    Layer.buildWithScope(databaseLayer(database.url, 4), scope),
  );
  const db = Context.get(services, Database);
  return {
    store: enrolmentRedemptionStorePostgres(db),
    admin: postgresAdmin(db),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await database.drop();
    },
  };
}

function postgresAdmin(db: (typeof Database)["Service"]): Admin {
  return {
    seedOrganisation: (id) =>
      db
        .insert(postgres.organisations)
        .values({ id, provider: "dev", externalId: randomUUID() })
        .pipe(Effect.asVoid),
    seedUser: (row) => db.insert(postgres.users).values(row).pipe(Effect.asVoid),
    seedFleet: (row) =>
      db
        .insert(postgres.fleets)
        .values({ ...row, name: row.slug, version: 1 })
        .pipe(Effect.asVoid),
    seedToken: (row) => db.insert(postgres.enrolmentTokens).values(row).pipe(Effect.asVoid),
    seedCredential: (row) =>
      db
        .insert(postgres.agentCredentials)
        .values({ ...row, algorithm: "EdDSA" })
        .pipe(Effect.asVoid),
    setActive: (userId, active) =>
      db
        .update(postgres.users)
        .set({ active })
        .where(eq(postgres.users.id, userId))
        .pipe(Effect.asVoid),
    tokenState: (tokenId) =>
      Effect.map(
        db
          .select({
            uses: postgres.enrolmentTokens.uses,
            revokedAt: postgres.enrolmentTokens.revokedAt,
          })
          .from(postgres.enrolmentTokens)
          .where(eq(postgres.enrolmentTokens.id, tokenId)),
        ([row]) => row,
      ),
    agents: (organisationId) =>
      db
        .select({
          id: postgres.users.id,
          displayName: postgres.users.displayName,
          agentRank: postgres.users.agentRank,
          agentFleetId: postgres.users.agentFleetId,
          agentShip: postgres.users.agentShip,
          active: postgres.users.active,
        })
        .from(postgres.users)
        .where(
          and(
            eq(postgres.users.organisationId, organisationId),
            isNotNull(postgres.users.agentRank),
          ),
        )
        .orderBy(asc(postgres.users.displayName)),
    ships: (fleetId) =>
      Effect.map(
        db
          .select({ name: postgres.ships.name })
          .from(postgres.ships)
          .where(eq(postgres.ships.fleetId, fleetId)),
        (rows) => rows.map((row) => row.name).sort(),
      ),
    credentials: (organisationId) =>
      db
        .select({
          id: postgres.agentCredentials.id,
          userId: postgres.agentCredentials.userId,
          fingerprint: postgres.agentCredentials.fingerprint,
          scopes: postgres.agentCredentials.scopes,
          enrolmentTokenId: postgres.agentCredentials.enrolmentTokenId,
          revokedAt: postgres.agentCredentials.revokedAt,
        })
        .from(postgres.agentCredentials)
        .where(eq(postgres.agentCredentials.organisationId, organisationId))
        .orderBy(asc(postgres.agentCredentials.id)),
    audits: (organisationId) =>
      db
        .select({
          action: postgres.auditLogs.action,
          organisationId: postgres.auditLogs.organisationId,
          entityId: postgres.auditLogs.entityId,
          actorType: postgres.auditLogs.actorType,
          actorId: postgres.auditLogs.actorId,
          actorDisplayName: postgres.auditLogs.actorDisplayName,
          changes: postgres.auditLogs.changes,
        })
        .from(postgres.auditLogs)
        .where(eq(postgres.auditLogs.organisationId, organisationId))
        .orderBy(asc(postgres.auditLogs.action), asc(postgres.auditLogs.entityId)),
  };
}

const captain = (
  name: string,
  ship: string | null,
  key: AgentKey,
  extra: Partial<EnrolmentRequest> = {},
): EnrolmentRequest => ({
  name,
  rank: "captain",
  ship,
  model: "example-model",
  ircNick: null,
  certificate: key.certificate,
  scopes: ["api", "irc"],
  ...extra,
});

const rearAdmiral = (
  name: string,
  key: AgentKey,
  extra: Partial<EnrolmentRequest> = {},
): EnrolmentRequest => ({
  name,
  rank: "rearAdmiral",
  ship: null,
  model: "example-model",
  ircNick: null,
  certificate: key.certificate,
  scopes: ["api", "irc"],
  ...extra,
});

/** Whether an enrolment created an agent or only answered for a registered certificate, or how it was refused. */
const settle = (effect: Effect.Effect<{ readonly created: boolean }, unknown>) =>
  Effect.map(Effect.result(effect), (result) =>
    Result.isSuccess(result)
      ? result.success.created
        ? "created"
        : "answered"
      : ((result.failure as { readonly detail?: string }).detail ?? "error"),
  );

const usedUp = "This enrolment token has been used up.";

function cases(open: () => Promise<Backend>) {
  let b: Backend;
  beforeAll(async () => {
    b = await open();
  });
  afterAll(async () => {
    await b?.close();
  });

  const fresh = () =>
    Effect.gen(function* () {
      const ids: Ids = {
        organisation: randomUUID(),
        admin: randomUUID(),
        alpha: randomUUID(),
        bravo: randomUUID(),
      };
      yield* b.admin.seedOrganisation(ids.organisation);
      yield* b.admin.seedUser({
        id: ids.admin,
        organisationId: ids.organisation,
        subject: `admin-${ids.admin}`,
        displayName: "Example Admin",
        role: "admin",
      });
      yield* b.admin.seedFleet({ id: ids.alpha, organisationId: ids.organisation, slug: "alpha" });
      yield* b.admin.seedFleet({ id: ids.bravo, organisationId: ids.organisation, slug: "bravo" });
      return ids;
    });

  const grantOf = (
    ids: Ids,
    options: {
      readonly maxUses?: number;
      readonly expiresAt?: Date;
      readonly revokedAt?: Date;
      readonly fleetId?: string;
    } = {},
  ) =>
    Effect.gen(function* () {
      const fleetId = options.fleetId ?? ids.alpha;
      const { row } = newEnrolmentGrant({
        organisationId: ids.organisation,
        fleetId,
        createdById: ids.admin,
        lifetime: 3600,
        maxUses: options.maxUses ?? 16,
      });
      yield* b.admin.seedToken({
        ...row,
        expiresAt: options.expiresAt ?? row.expiresAt,
        revokedAt: options.revokedAt ?? null,
        revokedById: options.revokedAt ? ids.admin : null,
      });
      return { tokenId: row.id, organisationId: ids.organisation, fleetId } satisfies Grant;
    });

  const enrol = (grant: Grant, payload: EnrolmentRequest, store = b.store) =>
    enrolWith(store, grant, payload);

  const stateOf = (ids: Ids, tokenId: string) =>
    Effect.all({
      agents: b.admin.agents(ids.organisation),
      credentials: b.admin.credentials(ids.organisation),
      audits: b.admin.audits(ids.organisation),
      ships: b.admin.ships(ids.alpha),
      token: b.admin.tokenState(tokenId),
    });

  const auditActions = (rows: readonly AuditState[]) => rows.map((row) => row.action).sort();

  test("check and locked fleet reads accept UUID casing and keep organisation scope", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const foreign = yield* fresh();
        const organisationId = ids.organisation.toUpperCase();
        const fleetId = ids.alpha.toUpperCase();
        const checked = yield* b.store.read((tx) => tx.fleet(organisationId, fleetId));
        expect(checked).toMatchObject({
          id: ids.alpha,
          organisationId: ids.organisation,
          slug: "alpha",
          version: 1,
          createdAt: expect.any(Date),
        });
        const locked = yield* b.store.transaction(ids.organisation, (tx) =>
          tx.lockFleet(organisationId, fleetId),
        );
        expect(locked).toEqual(checked);
        expect(
          yield* b.store.read((tx) => tx.fleet(foreign.organisation, fleetId)),
        ).toBeUndefined();
        expect(
          yield* b.store.transaction(foreign.organisation, (tx) =>
            tx.lockFleet(foreign.organisation, fleetId),
          ),
        ).toBeUndefined();
      }),
    ));

  test("a grant registers a captain with its ship, key, use and audit rows in one transaction", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 4 });
        const key = agentKey();
        const result = yield* enrol(grant, captain("Kestrel", "Swift", key));
        expect(result.created).toBe(true);
        const { agentId, credentialId } = result.enrolled;
        expect(result.enrolled).toEqual({
          agentId,
          credentialId,
          fingerprint: key.fingerprint,
        });
        expect(yield* b.admin.agents(ids.organisation)).toEqual([
          {
            id: agentId,
            displayName: "Kestrel",
            agentRank: "captain",
            agentFleetId: ids.alpha,
            agentShip: "Swift",
            active: true,
          },
        ]);
        expect(yield* b.admin.ships(ids.alpha)).toEqual(["Swift"]);
        expect(yield* b.admin.credentials(ids.organisation)).toEqual([
          {
            id: credentialId,
            userId: agentId,
            fingerprint: key.fingerprint,
            scopes: ["api", "irc"],
            enrolmentTokenId: grant.tokenId,
            revokedAt: null,
          },
        ]);
        expect(yield* b.admin.tokenState(grant.tokenId)).toMatchObject({
          uses: 1,
          revokedAt: null,
        });

        const audits = yield* b.admin.audits(ids.organisation);
        expect(auditActions(audits)).toEqual([
          "agentCredentialAdded",
          "agentEnrolled",
          "enrolmentTokenUsed",
        ]);
        for (const row of audits) {
          expect(row).toMatchObject({
            organisationId: ids.organisation,
            actorType: "integration",
            actorId: null,
            actorDisplayName: "Enrolment token",
          });
        }
        const byAction = (action: string) => audits.find((row) => row.action === action)!;
        expect(byAction("agentEnrolled")).toMatchObject({
          entityId: agentId,
          changes: { enrolmentTokenId: grant.tokenId, fleetId: ids.alpha, rank: "captain" },
        });
        expect(byAction("agentCredentialAdded")).toMatchObject({
          entityId: credentialId,
          changes: { agentId, fingerprint: key.fingerprint, enrolmentTokenId: grant.tokenId },
        });
        expect(byAction("enrolmentTokenUsed")).toMatchObject({
          entityId: grant.tokenId,
          changes: { agentId, credentialId, agentCreated: true, uses: 1 },
        });
        if (b.admin.foreignKeyViolations) expect(yield* b.admin.foreignKeyViolations()).toBe(0);
      }),
    ));

  test("the same certificate and scopes again answers the same IDs and writes nothing", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 4 });
        const key = agentKey();
        const first = yield* enrol(grant, rearAdmiral("Petrel", key));
        const before = yield* stateOf(ids, grant.tokenId);
        const again = yield* enrol(grant, rearAdmiral("Petrel", key));
        expect(again).toEqual({ created: false, enrolled: first.enrolled });
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(before);

        const scopes = yield* Effect.flip(
          enrol(grant, rearAdmiral("Petrel", key, { scopes: ["api"] })),
        );
        expect(scopes).toMatchObject({
          status: 409,
          detail: "This certificate is registered with other scopes.",
        });
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(before);
      }),
    ));

  test("a certificate held by another agent, or revoked in the organisation, is refused and rolls back", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 8 });
        const kestrel = agentKey();
        const first = yield* enrol(grant, captain("Kestrel", "Swift", kestrel));
        const before = yield* stateOf(ids, grant.tokenId);

        const held = yield* Effect.flip(enrol(grant, captain("Merlin", "Tern", kestrel)));
        expect(held).toMatchObject({
          status: 409,
          detail: "This certificate is already registered.",
        });
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(before);

        const revoked = agentKey();
        yield* b.admin.seedCredential({
          id: randomUUID(),
          organisationId: ids.organisation,
          userId: first.enrolled.agentId,
          fingerprint: revoked.fingerprint,
          certificate: revoked.certificate,
          publicKey: `public-key-${randomUUID()}`,
          scopes: ["api"],
          revokedAt: new Date(),
        });
        const beforeRevoked = yield* stateOf(ids, grant.tokenId);
        const refused = yield* Effect.flip(enrol(grant, captain("Merlin", "Tern", revoked)));
        expect(refused).toMatchObject({
          status: 409,
          detail: "This certificate was revoked. Generate a new key and certificate.",
        });
        // Merlin is written before the certificate is refused, so the refusal rolls it back too.
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(beforeRevoked);
        expect((yield* b.admin.agents(ids.organisation)).map((agent) => agent.displayName)).toEqual(
          ["Kestrel"],
        );
      }),
    ));

  test("a name held in another fleet, a deactivated agent or another rank is refused", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const alpha = yield* grantOf(ids, { maxUses: 8 });
        const bravo = yield* grantOf(ids, { maxUses: 8, fleetId: ids.bravo });
        const kestrel = yield* enrol(alpha, captain("Kestrel", "Swift", agentKey()));
        const agentId = kestrel.enrolled.agentId;

        expect(
          yield* Effect.flip(enrol(bravo, captain("kestrel", "Gull", agentKey()))),
        ).toMatchObject({
          status: 409,
          detail:
            "The name kestrel is taken: agent Kestrel of fleet alpha has it, and agent names are unique in an organisation, ignoring case. Choose another name.",
        });

        expect(yield* Effect.flip(enrol(alpha, rearAdmiral("Kestrel", agentKey())))).toMatchObject({
          status: 409,
          detail: "Agent 'Kestrel' is registered with the rank captain.",
        });

        yield* b.admin.setActive(agentId, false);
        expect(
          yield* Effect.flip(enrol(alpha, captain("Kestrel", "Swift", agentKey()))),
        ).toMatchObject({
          status: 409,
          detail: "Agent 'Kestrel' is deactivated. Ask an administrator to reactivate it.",
        });
      }),
    ));

  test("an expired, revoked or used-up grant registers nothing, but a known certificate still answers", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const expired = yield* grantOf(ids, { expiresAt: new Date(Date.now() - 1000) });
        expect(
          yield* Effect.flip(enrol(expired, captain("Gannet", "Bass", agentKey()))),
        ).toMatchObject({ status: 401, detail: "This enrolment token has expired." });

        const revoked = yield* grantOf(ids, { revokedAt: new Date(Date.now() - 1000) });
        expect(
          yield* Effect.flip(enrol(revoked, captain("Tystie", "Rock", agentKey()))),
        ).toMatchObject({ status: 401, detail: "This enrolment token was revoked." });

        const single = yield* grantOf(ids, { maxUses: 1 });
        const key = agentKey();
        expect(yield* enrol(single, captain("Kestrel", "Swift", key))).toMatchObject({
          created: true,
        });
        expect(
          yield* Effect.flip(enrol(single, captain("Skua", "Rock", agentKey()))),
        ).toMatchObject({ status: 401, detail: usedUp });
        const known = yield* enrol(single, captain("Kestrel", "Swift", key));
        expect(known.created).toBe(false);
        expect(yield* b.admin.tokenState(single.tokenId)).toMatchObject({ uses: 1 });
        expect((yield* b.admin.agents(ids.organisation)).map((agent) => agent.displayName)).toEqual(
          ["Kestrel"],
        );
      }),
    ));

  test("a ship rule is refused before anything is written", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids);
        const before = yield* stateOf(ids, grant.tokenId);
        expect(yield* Effect.flip(enrol(grant, captain("Merlin", null, agentKey())))).toMatchObject(
          { status: 400, errors: { ship: ["A captain needs a ship."] } },
        );
        expect(
          yield* Effect.flip(enrol(grant, rearAdmiral("Halyard", agentKey(), { ship: "Swift" }))),
        ).toMatchObject({
          status: 400,
          errors: { ship: ["A rear admiral must not supply a ship."] },
        });
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(before);
      }),
    ));

  test("ship names are shared within a fleet regardless of case, including non-ASCII letters", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 8 });
        yield* enrol(grant, captain("Kestrel", "Swift", agentKey()));
        yield* enrol(grant, captain("Merlin", "swift", agentKey()));
        expect(yield* b.admin.ships(ids.alpha)).toEqual(["Swift"]);
        yield* enrol(grant, captain("Fulmar", "Ærø", agentKey()));
        yield* enrol(grant, captain("Tern", "ærø", agentKey()));
        expect(yield* b.admin.ships(ids.alpha)).toEqual(["Swift", "Ærø"]);
        expect(
          (yield* b.admin.agents(ids.organisation)).map((agent) => agent.agentShip).sort(),
        ).toEqual(["Swift", "Swift", "Ærø", "Ærø"]);
      }),
    ));

  test("an existing officer gains a key without a new agent or ship", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 4 });
        const first = yield* enrol(grant, captain("Kestrel", "Swift", agentKey()));
        expect(first.created).toBe(true);
        const second = yield* enrol(grant, captain("Kestrel", "Elsewhere", agentKey("p256")));
        expect(second.created).toBe(true);
        expect(second.enrolled.agentId).toBe(first.enrolled.agentId);
        expect(second.enrolled.credentialId).not.toBe(first.enrolled.credentialId);
        expect(yield* b.admin.agents(ids.organisation)).toEqual([
          expect.objectContaining({ id: first.enrolled.agentId, agentShip: "Swift" }),
        ]);
        expect(yield* b.admin.ships(ids.alpha)).toEqual(["Swift"]);
        const used = (yield* b.admin.audits(ids.organisation)).filter(
          (row) => row.action === "enrolmentTokenUsed",
        );
        expect(used.map((row) => row.changes.agentCreated).sort()).toEqual([false, true]);
        expect(
          (yield* b.admin.audits(ids.organisation)).filter((row) => row.action === "agentEnrolled"),
        ).toHaveLength(1);
      }),
    ));

  test("a check reports new, existing and refused officers, and changes nothing or uses no grant", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 4 });
        yield* enrol(grant, captain("Kestrel", "Swift", agentKey()));
        const before = yield* stateOf(ids, grant.tokenId);
        const { items } = yield* checkEnrolmentWith(b.store, grant, {
          agents: [
            { name: "kestrel", rank: "captain", ship: "Elsewhere", ircNick: null },
            { name: "Eider", rank: "captain", ship: "Down", ircNick: null },
            { name: "Kestrel", rank: "rearAdmiral", ship: null, ircNick: null },
            { name: "Shag", rank: "captain", ship: null, ircNick: null },
          ],
        });
        expect(items).toEqual([
          { name: "kestrel", outcome: "existing", detail: null },
          { name: "Eider", outcome: "new", detail: null },
          {
            name: "Kestrel",
            outcome: "refused",
            detail: "Agent 'Kestrel' is registered with the rank captain.",
          },
          {
            name: "Shag",
            outcome: "refused",
            detail:
              "One or more validation errors occurred. Correct the listed fields. A captain needs a ship.",
          },
        ]);
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(before);
      }),
    ));

  test("a grant is only redeemed or checked with its own organisation's fleet", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const foreign = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 4 });
        const before = yield* stateOf(ids, grant.tokenId);
        expect(
          yield* Effect.flip(
            enrol(
              { ...grant, organisationId: foreign.organisation },
              captain("Gannet", "Bass", agentKey()),
            ),
          ),
        ).toMatchObject({ status: 401, detail: "A valid enrolment token is required." });
        expect(
          yield* Effect.flip(
            checkEnrolmentWith(
              b.store,
              { ...grant, organisationId: foreign.organisation },
              {
                agents: [{ name: "Eider", rank: "captain", ship: "Down", ircNick: null }],
              },
            ),
          ),
        ).toMatchObject({ status: 401, detail: "A valid enrolment token is required." });
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(before);
      }),
    ));

  test("concurrent last-use requests spend a grant no more than it allows", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 2 });
        const names = ["Tern", "Noddy", "Skimmer", "Gadfly", "Prion"];
        const outcomes = yield* Effect.all(
          names.map((name) => settle(enrol(grant, captain(`Race-${name}`, "Spray", agentKey())))),
          { concurrency: "unbounded" },
        );
        expect(outcomes.filter((outcome) => outcome === "created")).toHaveLength(2);
        expect(outcomes.filter((outcome) => outcome === usedUp)).toHaveLength(3);
        expect(yield* b.admin.tokenState(grant.tokenId)).toMatchObject({ uses: 2 });
        expect(yield* b.admin.agents(ids.organisation)).toHaveLength(2);
      }),
    ));

  test("concurrent requests for one new officer create one agent, and each key is registered", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 2 });
        const results = yield* Effect.all(
          [agentKey(), agentKey()].map((key) => enrol(grant, captain("Race-Twin", "Spray", key))),
          { concurrency: "unbounded" },
        );
        expect(results.map((result) => result.created)).toEqual([true, true]);
        expect(results[0]!.enrolled.agentId).toBe(results[1]!.enrolled.agentId);
        expect(yield* b.admin.agents(ids.organisation)).toHaveLength(1);
        expect(yield* b.admin.credentials(ids.organisation)).toHaveLength(2);
        expect(yield* b.admin.tokenState(grant.tokenId)).toMatchObject({ uses: 2 });
      }),
    ));

  test("concurrent requests with one certificate register one credential and one use", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 4 });
        const key = agentKey();
        const outcomes = yield* Effect.all(
          Array.from({ length: 4 }, () => enrol(grant, captain("Duplex", "Spray", key))),
          { concurrency: "unbounded" },
        );
        expect(outcomes.filter((result) => result.created)).toHaveLength(1);
        const agentIds = new Set(outcomes.map((result) => result.enrolled.agentId));
        const credentialIds = new Set(outcomes.map((result) => result.enrolled.credentialId));
        expect([agentIds.size, credentialIds.size]).toEqual([1, 1]);
        expect(
          (yield* b.admin.credentials(ids.organisation)).filter(
            (row) => row.fingerprint === key.fingerprint,
          ),
        ).toHaveLength(1);
        expect(yield* b.admin.tokenState(grant.tokenId)).toMatchObject({ uses: 1 });
      }),
    ));

  test("a failure after the writes rolls back the agent, ship, credential, use and audit", () =>
    run(
      Effect.gen(function* () {
        const ids = yield* fresh();
        const grant = yield* grantOf(ids, { maxUses: 4 });
        const before = yield* stateOf(ids, grant.tokenId);
        const failing: EnrolmentRedemptionStore = {
          ...b.store,
          transaction: (organisation, work) =>
            b.store.transaction(organisation, (tx) =>
              work({
                ...tx,
                audit: (rows) =>
                  tx
                    .audit(rows)
                    .pipe(
                      Effect.andThen(
                        rows.some((row) => row.action === "enrolmentTokenUsed")
                          ? Effect.die(new Error("forced rollback"))
                          : Effect.void,
                      ),
                    ),
              }),
            ),
        };
        const key = agentKey();
        const exit = yield* Effect.exit(enrol(grant, captain("Kestrel", "Swift", key), failing));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(yield* stateOf(ids, grant.tokenId)).toEqual(before);
        expect(yield* b.admin.ships(ids.alpha)).toEqual([]);

        expect(yield* enrol(grant, captain("Kestrel", "Swift", key))).toMatchObject({
          created: true,
        });
        expect(yield* b.admin.ships(ids.alpha)).toEqual(["Swift"]);
        expect(yield* b.admin.tokenState(grant.tokenId)).toMatchObject({ uses: 1 });
      }),
    ));
}

describe("fleet enrolment redemption on SQLite", () => cases(sqliteBackend));

describe.skipIf(!testDatabase)("fleet enrolment redemption on PostgreSQL", () =>
  cases(postgresBackend),
);
