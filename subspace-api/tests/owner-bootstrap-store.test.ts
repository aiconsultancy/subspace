import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Exit, Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { pairedSubject } from "../src/identity";
import {
  BootstrapRefused,
  bootstrapOwner,
  ensureOrganisation,
  ensureOwner,
} from "../src/pairing-owner";
import { pairingInvitePrefix, readPairingInvite } from "../src/pairing-invites";
import * as postgres from "../src/schema";
import type { OwnerBootstrap, OwnerRequest } from "../src/stores/owner-bootstrap/contract";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import {
  bootstrapOwnerSqlite,
  ensureOrganisationSqlite,
  ensureOwnerSqlite,
} from "../src/stores/owner-bootstrap/sqlite";
import { allocatedUsername } from "../src/usernames";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * The owner bootstrap on a migrated SQLite file and a freshly migrated PostgreSQL database. Each
 * case runs in its own organisation, with fictional people, devices and invites. Each bootstrap
 * is one transaction that either commits or rolls back, and the refusals must leave nothing
 * changed.
 */

type PgDb = (typeof Database)["Service"];

type Outcome = {
  readonly organisationId: string;
  readonly organisationCreated: boolean;
  readonly owner: {
    readonly id: string;
    readonly displayName: string;
    readonly username: string | null;
  };
  readonly ownerCreated: boolean;
  readonly ownerReactivated: boolean;
  readonly invite: { readonly id: string; readonly token: string; readonly expiresAt: Date };
  readonly revokedInvites: number;
  readonly revokedDevices: number;
  readonly keptDevices: number;
  readonly cascade: { readonly devices: number; readonly invites: number };
};

type Owned = {
  readonly owner: { readonly id: string; readonly displayName: string; readonly active: boolean };
  readonly registered?: { readonly action: string; readonly entityId?: string | null };
  readonly reactivated: boolean;
};

type Ensure = {
  readonly organisation: (
    externalId: string,
  ) => Effect.Effect<{ id: string; created: boolean }, unknown>;
  readonly owner: (organisationId: string, request: OwnerRequest) => Effect.Effect<Owned, unknown>;
};

type Backend = {
  readonly bootstrap: (request: OwnerBootstrap) => Effect.Effect<Outcome, unknown>;
  readonly ensure: <A>(
    work: (ensure: Ensure) => Effect.Effect<A, unknown>,
  ) => Effect.Effect<A, unknown>;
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
  readonly createdAt?: Date;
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
  readonly pairingInviteId?: string;
};
type InviteSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly redeemedAt?: Date | null;
  readonly createdById?: string | null;
  readonly createdByCredentialId?: string | null;
};
type MemberRecord = {
  readonly id: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role: "admin" | "member";
  readonly active: boolean;
  readonly username: string | null;
};
type DeviceRecord = {
  readonly id: string;
  readonly userId: string;
  readonly revokedAt: Date | null;
  readonly revokedById: string | null;
  readonly pairingInviteId: string | null;
};
type InviteRecord = {
  readonly id: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly redeemedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly createdById: string | null;
  readonly createdByCredentialId: string | null;
};
type AuditRecord = {
  readonly id: string;
  readonly action: string;
  readonly entityType: string;
  readonly entityId: string | null;
  readonly summary: string;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly actorDisplayName: string | null;
  readonly source: string;
  readonly changes: Record<string, unknown>;
};
type Admin = {
  readonly organisation: (row: {
    id: string;
    provider: "pairing";
    externalId: string;
  }) => Effect.Effect<void, unknown>;
  readonly member: (row: MemberSeed) => Effect.Effect<void, unknown>;
  readonly device: (row: DeviceSeed) => Effect.Effect<void, unknown>;
  readonly invite: (row: InviteSeed) => Effect.Effect<void, unknown>;
  readonly updateMember: (
    id: string,
    patch: { readonly active: boolean },
  ) => Effect.Effect<void, unknown>;
  readonly organisationIdOf: (externalId: string) => Effect.Effect<string | undefined, unknown>;
  readonly members: (organisationId: string) => Effect.Effect<readonly MemberRecord[], unknown>;
  readonly devices: (organisationId: string) => Effect.Effect<readonly DeviceRecord[], unknown>;
  readonly invites: (organisationId: string) => Effect.Effect<readonly InviteRecord[], unknown>;
  readonly audits: (organisationId: string) => Effect.Effect<readonly AuditRecord[], unknown>;
  /** Foreign keys that the database would refuse. PostgreSQL enforces them on every write. */
  readonly foreignKeyViolations: () => Effect.Effect<number, unknown>;
};

/** Ends a transaction without committing it, so that its writes are rolled back. */
class Rollback extends Error {}

const newId = () => randomUUID();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const day = 86_400_000;
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
  rows.toSorted((a, b) => a.id.localeCompare(b.id));

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const db = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return {
    bootstrap: (request) =>
      bootstrapOwnerSqlite(
        sqliteIssueActivity(db, () => Effect.void),
        request,
      ),
    ensure: (work) =>
      db.transaction((tx) =>
        work({
          organisation: (externalId) => ensureOrganisationSqlite(tx, externalId),
          owner: (organisationId, request) => ensureOwnerSqlite(tx, organisationId, request),
        }),
      ),
    admin: sqliteAdmin(db),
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
    updateMember: (id, patch) =>
      db.update(sqlite.users).set(patch).where(eq(sqlite.users.id, id)).pipe(Effect.asVoid),
    organisationIdOf: (externalId) =>
      db
        .select({ id: sqlite.organisations.id })
        .from(sqlite.organisations)
        .where(eq(sqlite.organisations.externalId, externalId))
        .pipe(Effect.map(([row]) => row?.id)),
    members: (organisationId) =>
      db
        .select({
          id: sqlite.users.id,
          subject: sqlite.users.subject,
          displayName: sqlite.users.displayName,
          role: sqlite.users.role,
          active: sqlite.users.active,
          username: sqlite.users.username,
        })
        .from(sqlite.users)
        .where(eq(sqlite.users.organisationId, organisationId))
        .pipe(Effect.map(byId)),
    devices: (organisationId) =>
      db
        .select({
          id: sqlite.agentCredentials.id,
          userId: sqlite.agentCredentials.userId,
          revokedAt: sqlite.agentCredentials.revokedAt,
          revokedById: sqlite.agentCredentials.revokedById,
          pairingInviteId: sqlite.agentCredentials.pairingInviteId,
        })
        .from(sqlite.agentCredentials)
        .where(eq(sqlite.agentCredentials.organisationId, organisationId))
        .pipe(Effect.map(byId)),
    invites: (organisationId) =>
      db
        .select({
          id: sqlite.pairingInvites.id,
          userId: sqlite.pairingInvites.userId,
          tokenHash: sqlite.pairingInvites.tokenHash,
          expiresAt: sqlite.pairingInvites.expiresAt,
          redeemedAt: sqlite.pairingInvites.redeemedAt,
          revokedAt: sqlite.pairingInvites.revokedAt,
          createdById: sqlite.pairingInvites.createdById,
          createdByCredentialId: sqlite.pairingInvites.createdByCredentialId,
        })
        .from(sqlite.pairingInvites)
        .where(eq(sqlite.pairingInvites.organisationId, organisationId))
        .pipe(Effect.map(byId)),
    audits: (organisationId) =>
      db
        .select({
          id: sqlite.auditLogs.id,
          action: sqlite.auditLogs.action,
          entityType: sqlite.auditLogs.entityType,
          entityId: sqlite.auditLogs.entityId,
          summary: sqlite.auditLogs.summary,
          actorType: sqlite.auditLogs.actorType,
          actorId: sqlite.auditLogs.actorId,
          actorDisplayName: sqlite.auditLogs.actorDisplayName,
          source: sqlite.auditLogs.source,
          changes: sqlite.auditLogs.changes,
        })
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.organisationId, organisationId))
        .pipe(Effect.map(byId)),
    foreignKeyViolations: () =>
      db.$client<{ readonly table: string }>`PRAGMA foreign_key_check`.pipe(
        Effect.map((rows) => rows.length),
      ),
  };
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("owner_bootstrap_store");
  const layer = databaseLayer(database.url, 4);
  const withDb = <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) =>
    Effect.flatMap(Database, use).pipe(Effect.provide(layer));
  return {
    bootstrap: (request) => bootstrapOwner(request).pipe(Effect.provide(layer)),
    ensure: (work) =>
      withDb((db) =>
        db.transaction((tx) =>
          work({
            organisation: (externalId) => ensureOrganisation(tx, externalId),
            owner: (organisationId, request) => ensureOwner(tx, organisationId, request),
          }),
        ),
      ),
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
    updateMember: (id, patch) =>
      withDb((db) => db.update(postgres.users).set(patch).where(eq(postgres.users.id, id))).pipe(
        Effect.asVoid,
      ),
    organisationIdOf: (externalId) =>
      withDb((db) =>
        db
          .select({ id: postgres.organisations.id })
          .from(postgres.organisations)
          .where(eq(postgres.organisations.externalId, externalId)),
      ).pipe(Effect.map(([row]) => row?.id)),
    members: (organisationId) =>
      withDb((db) =>
        db
          .select({
            id: postgres.users.id,
            subject: postgres.users.subject,
            displayName: postgres.users.displayName,
            role: postgres.users.role,
            active: postgres.users.active,
            username: postgres.users.username,
          })
          .from(postgres.users)
          .where(eq(postgres.users.organisationId, organisationId)),
      ).pipe(Effect.map(byId)),
    devices: (organisationId) =>
      withDb((db) =>
        db
          .select({
            id: postgres.agentCredentials.id,
            userId: postgres.agentCredentials.userId,
            revokedAt: postgres.agentCredentials.revokedAt,
            revokedById: postgres.agentCredentials.revokedById,
            pairingInviteId: postgres.agentCredentials.pairingInviteId,
          })
          .from(postgres.agentCredentials)
          .where(eq(postgres.agentCredentials.organisationId, organisationId)),
      ).pipe(Effect.map(byId)),
    invites: (organisationId) =>
      withDb((db) =>
        db
          .select({
            id: postgres.pairingInvites.id,
            userId: postgres.pairingInvites.userId,
            tokenHash: postgres.pairingInvites.tokenHash,
            expiresAt: postgres.pairingInvites.expiresAt,
            redeemedAt: postgres.pairingInvites.redeemedAt,
            revokedAt: postgres.pairingInvites.revokedAt,
            createdById: postgres.pairingInvites.createdById,
            createdByCredentialId: postgres.pairingInvites.createdByCredentialId,
          })
          .from(postgres.pairingInvites)
          .where(eq(postgres.pairingInvites.organisationId, organisationId)),
      ).pipe(Effect.map(byId)),
    audits: (organisationId) =>
      withDb((db) =>
        db
          .select({
            id: postgres.auditLogs.id,
            action: postgres.auditLogs.action,
            entityType: postgres.auditLogs.entityType,
            entityId: postgres.auditLogs.entityId,
            summary: postgres.auditLogs.summary,
            actorType: postgres.auditLogs.actorType,
            actorId: postgres.auditLogs.actorId,
            actorDisplayName: postgres.auditLogs.actorDisplayName,
            source: postgres.auditLogs.source,
            changes: postgres.auditLogs.changes,
          })
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, organisationId)),
      ).pipe(Effect.map(byId)),
    foreignKeyViolations: () => Effect.succeed(0),
  };
}

function cases(open: () => Promise<Backend>) {
  let b: Backend;
  beforeAll(async () => {
    b = await open();
  });
  afterAll(async () => {
    await b?.close();
  });

  const request = (
    externalOrganisation: string,
    extra: Partial<OwnerBootstrap> = {},
  ): OwnerBootstrap => ({
    externalOrganisation,
    displayName: "Ada Lovelace",
    email: null,
    lifetime: 900,
    reserved: new Set(),
    ...extra,
  });

  const fresh = () => {
    const id = newId();
    const externalId = newId();
    return Effect.map(b.admin.organisation({ id, provider: "pairing", externalId }), () => ({
      id,
      externalId,
    }));
  };

  const pairedPerson = (
    organisationId: string,
    fields: Pick<MemberSeed, "displayName" | "role"> &
      Partial<Pick<MemberSeed, "active" | "createdAt">>,
  ) => {
    const id = newId();
    const row: MemberSeed = { id, organisationId, subject: pairedSubject(id), ...fields };
    return Effect.map(b.admin.member(row), () => row);
  };

  const device = (
    organisationId: string,
    userId: string,
    extra: Partial<Pick<DeviceSeed, "pairingInviteId">> = {},
  ) => {
    const row: DeviceSeed = {
      id: newId(),
      organisationId,
      userId,
      fingerprint: sha(newId()),
      algorithm: "EdDSA",
      certificate: `certificate-${newId()}`,
      publicKey: `public-key-${newId()}`,
      scopes: ["api"],
      ...extra,
    };
    return Effect.map(b.admin.device(row), () => row.id);
  };

  const snapshot = (organisationId: string) =>
    Effect.gen(function* () {
      return {
        members: yield* b.admin.members(organisationId),
        devices: yield* b.admin.devices(organisationId),
        invites: yield* b.admin.invites(organisationId),
        audits: yield* b.admin.audits(organisationId),
      };
    });

  test("the first run creates the organisation and owner, issues an invite, and audits it all as the host", () =>
    run(
      Effect.gen(function* () {
        const externalOrganisation = newId();
        const before = Date.now();
        const result = yield* b.bootstrap(request(externalOrganisation));
        const after = Date.now();
        expect(result).toMatchObject({
          organisationCreated: true,
          ownerCreated: true,
          ownerReactivated: false,
          revokedInvites: 0,
          revokedDevices: 0,
          keptDevices: 0,
          cascade: { devices: 0, invites: 0 },
          owner: { displayName: "Ada Lovelace" },
        });
        const { organisationId } = result;
        expect(yield* b.admin.organisationIdOf(externalOrganisation)).toBe(organisationId);
        expect(result.owner.username).toMatch(allocatedUsername);

        const read = readPairingInvite(result.invite.token);
        expect(result.invite.token.startsWith(pairingInvitePrefix)).toBe(true);
        expect(read?.id).toBe(result.invite.id);
        expect(result.invite.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 900_000 - 2000);
        expect(result.invite.expiresAt.getTime()).toBeLessThanOrEqual(after + 900_000 + 2000);
        expect(
          (yield* b.admin.invites(organisationId)).find((row) => row.id === result.invite.id),
        ).toMatchObject({
          userId: result.owner.id,
          tokenHash: read!.hash.toString("hex"),
          createdById: null,
          createdByCredentialId: null,
          redeemedAt: null,
          revokedAt: null,
        });
        expect(yield* b.admin.members(organisationId)).toContainEqual(
          expect.objectContaining({
            id: result.owner.id,
            role: "admin",
            active: true,
            subject: pairedSubject(result.owner.id),
          }),
        );

        const audits = yield* b.admin.audits(organisationId);
        expect(audits.map((row) => row.action).toSorted()).toEqual([
          "memberRegistered",
          "pairingInviteCreated",
        ]);
        for (const row of audits)
          expect(row).toMatchObject({
            actorType: "integration",
            actorId: null,
            actorDisplayName: "Owner bootstrap",
            source: "cli",
          });
        expect(audits.find((row) => row.action === "memberRegistered")).toMatchObject({
          entityId: result.owner.id,
          changes: { provider: "pairing", role: "admin", username: result.owner.username },
        });
        expect(audits.find((row) => row.action === "pairingInviteCreated")).toMatchObject({
          entityId: result.invite.id,
          changes: { memberId: result.owner.id, createdByDeviceId: null },
        });
        expect(JSON.stringify(audits)).not.toContain(result.invite.token);
      }),
    ));

  test("a rerun finds the owner, replaces their pending invite and leaves an expired one as it is", () =>
    run(
      Effect.gen(function* () {
        const externalOrganisation = newId();
        const first = yield* b.bootstrap(request(externalOrganisation));
        const expired = newId();
        yield* b.admin.invite({
          id: expired,
          organisationId: first.organisationId,
          userId: first.owner.id,
          tokenHash: sha(expired),
          expiresAt: new Date(Date.now() - day),
        });

        const second = yield* b.bootstrap(request(externalOrganisation));
        expect(second).toMatchObject({
          organisationId: first.organisationId,
          organisationCreated: false,
          ownerCreated: false,
          ownerReactivated: false,
          revokedInvites: 1,
          owner: { id: first.owner.id },
        });
        const invites = new Map(
          (yield* b.admin.invites(first.organisationId)).map((row) => [row.id, row]),
        );
        expect(invites.get(first.invite.id)?.revokedAt).toBeInstanceOf(Date);
        expect(invites.get(second.invite.id)?.revokedAt).toBeNull();
        expect(invites.get(expired)?.revokedAt).toBeNull();

        const audits = yield* b.admin.audits(first.organisationId);
        expect(audits).toContainEqual(
          expect.objectContaining({
            action: "pairingInviteRevoked",
            entityId: first.invite.id,
            summary: "Revoked a pending pairing invite: a newer one replaces it.",
          }),
        );
        expect(audits.filter((row) => row.action === "memberRegistered")).toHaveLength(1);
      }),
    ));

  test("the owner is the oldest administrator who signs in with paired devices, and is restored only with reactivate", () =>
    run(
      Effect.gen(function* () {
        const { id: organisationId, externalId } = yield* fresh();
        const old = new Date(Date.UTC(2020, 0, 1));
        const providerAdminId = newId();
        yield* b.admin.member({
          id: providerAdminId,
          organisationId,
          subject: `provider-${newId()}`,
          displayName: "Provider Admin",
          role: "admin",
          createdAt: old,
        });
        yield* pairedPerson(organisationId, {
          displayName: "Pat Member",
          role: "member",
          createdAt: old,
        });
        const deactivated = yield* pairedPerson(organisationId, {
          displayName: "Dee Deactivated",
          role: "admin",
          active: false,
          createdAt: new Date(Date.UTC(2021, 0, 1)),
        });
        yield* pairedPerson(organisationId, {
          displayName: "Ada Active",
          role: "admin",
          active: true,
          createdAt: new Date(Date.UTC(2022, 0, 1)),
        });

        const refused = yield* Effect.flip(b.bootstrap(request(externalId)));
        expect(refused).toBeInstanceOf(BootstrapRefused);
        expect((refused as Error).message).toBe(
          "The owner Dee Deactivated is deactivated. Rerun with --reactivate to restore them.",
        );

        const restored = yield* b.bootstrap(request(externalId, { reactivate: true }));
        expect(restored).toMatchObject({
          organisationId,
          organisationCreated: false,
          ownerCreated: false,
          ownerReactivated: true,
          owner: { id: deactivated.id, displayName: "Dee Deactivated" },
          revokedDevices: 0,
          keptDevices: 0,
          cascade: { devices: 0, invites: 0 },
        });
        expect(
          (yield* b.admin.members(organisationId)).find((row) => row.id === deactivated.id),
        ).toMatchObject({ active: true });
        expect(
          (yield* b.admin.members(organisationId)).find((row) => row.id === providerAdminId),
        ).toMatchObject({ active: true });
        expect(yield* b.admin.audits(organisationId)).toContainEqual(
          expect.objectContaining({
            action: "memberReactivated",
            entityId: deactivated.id,
            changes: { active: true, devices: "none", deviceCount: 0, deviceCredentialIds: [] },
          }),
        );
      }),
    ));

  test("reactivating an owner with a device refuses without a choice, and rolls the whole bootstrap back", () =>
    run(
      Effect.gen(function* () {
        const { id: organisationId, externalId } = yield* fresh();
        const owner = yield* pairedPerson(organisationId, {
          displayName: "Dee Deactivated",
          role: "admin",
          active: false,
        });
        yield* device(organisationId, owner.id);
        const before = yield* snapshot(organisationId);

        const refused = yield* Effect.flip(b.bootstrap(request(externalId, { reactivate: true })));
        expect(refused).toBeInstanceOf(BootstrapRefused);
        expect((refused as Error).message).toBe(
          "The owner Dee Deactivated has 1 device credential(s) that would sign in again. Rerun with --revoke-devices to revoke them, or --keep-devices to let them sign in.",
        );
        expect(yield* snapshot(organisationId)).toEqual(before);
        expect(yield* b.admin.foreignKeyViolations()).toBe(0);
      }),
    ));

  test("keep reactivates the owner and leaves their devices signing in, audited as kept", () =>
    run(
      Effect.gen(function* () {
        const { id: organisationId, externalId } = yield* fresh();
        const owner = yield* pairedPerson(organisationId, {
          displayName: "Dee Deactivated",
          role: "admin",
          active: false,
        });
        const first = yield* device(organisationId, owner.id);
        const second = yield* device(organisationId, owner.id);

        const result = yield* b.bootstrap(
          request(externalId, { reactivate: true, devices: "keep" }),
        );
        expect(result).toMatchObject({
          ownerReactivated: true,
          keptDevices: 2,
          revokedDevices: 0,
          cascade: { devices: 0, invites: 0 },
        });
        for (const row of yield* b.admin.devices(organisationId)) expect(row.revokedAt).toBeNull();
        const reactivation = (yield* b.admin.audits(organisationId)).find(
          (row) => row.action === "memberReactivated",
        );
        expect(reactivation).toMatchObject({
          entityId: owner.id,
          changes: { active: true, devices: "kept", deviceCount: 2 },
        });
        expect((reactivation!.changes.deviceCredentialIds as string[]).toSorted()).toEqual(
          [first, second].toSorted(),
        );
      }),
    ));

  test("revoke revokes the owner's devices and what they issued, as the host", () =>
    run(
      Effect.gen(function* () {
        const { id: organisationId, externalId } = yield* fresh();
        const owner = yield* pairedPerson(organisationId, {
          displayName: "Dee Deactivated",
          role: "admin",
          active: false,
        });
        const colleague = yield* pairedPerson(organisationId, {
          displayName: "Bea Bird",
          role: "member",
        });
        const stolen = yield* device(organisationId, owner.id);
        const pending = newId();
        yield* b.admin.invite({
          id: pending,
          organisationId,
          userId: colleague.id,
          tokenHash: sha(pending),
          expiresAt: new Date(Date.now() + day),
          createdById: owner.id,
          createdByCredentialId: stolen,
        });
        const redeemed = newId();
        yield* b.admin.invite({
          id: redeemed,
          organisationId,
          userId: colleague.id,
          tokenHash: sha(redeemed),
          expiresAt: new Date(Date.now() + day),
          redeemedAt: new Date(Date.now() - day),
          createdById: owner.id,
          createdByCredentialId: stolen,
        });
        const paired = yield* device(organisationId, colleague.id, { pairingInviteId: redeemed });

        const result = yield* b.bootstrap(
          request(externalId, { reactivate: true, devices: "revoke" }),
        );
        expect(result).toMatchObject({
          ownerReactivated: true,
          revokedDevices: 1,
          keptDevices: 0,
          cascade: { devices: 1, invites: 1 },
        });

        const devices = new Map(
          (yield* b.admin.devices(organisationId)).map((row) => [row.id, row]),
        );
        expect(devices.get(stolen)?.revokedAt).toBeInstanceOf(Date);
        expect(devices.get(paired)?.revokedAt).toBeInstanceOf(Date);
        const invites = new Map(
          (yield* b.admin.invites(organisationId)).map((row) => [row.id, row]),
        );
        expect(invites.get(pending)?.revokedAt).toBeInstanceOf(Date);
        expect(invites.get(redeemed)?.revokedAt).toBeNull();

        const audits = yield* b.admin.audits(organisationId);
        expect(audits).toContainEqual(
          expect.objectContaining({
            action: "deviceCredentialRevoked",
            entityId: stolen,
            changes: expect.objectContaining({ cascade: { devices: 1, invites: 1 } }),
          }),
        );
        expect(audits).toContainEqual(
          expect.objectContaining({
            action: "pairingInviteRevoked",
            entityId: pending,
            changes: { memberId: colleague.id, issuingDeviceId: stolen },
          }),
        );
        expect(audits).toContainEqual(
          expect.objectContaining({
            action: "deviceCredentialRevoked",
            entityId: paired,
            changes: expect.objectContaining({ issuingDeviceId: stolen }),
          }),
        );
        expect(audits).toContainEqual(
          expect.objectContaining({
            action: "memberReactivated",
            changes: expect.objectContaining({ devices: "revoked", deviceCount: 1 }),
          }),
        );
        for (const row of audits.filter((audit) => audit.action.endsWith("Revoked")))
          expect(row).toMatchObject({ actorType: "integration", actorId: null, source: "cli" });
        expect(yield* b.admin.foreignKeyViolations()).toBe(0);
      }),
    ));

  test("a refused first run creates no organisation and no owner", () =>
    run(
      Effect.gen(function* () {
        const externalOrganisation = newId();
        const refused = yield* Effect.flip(
          b.bootstrap({ ...request(externalOrganisation), displayName: undefined }),
        );
        expect((refused as Error).message).toBe("Give the owner's name with --name.");
        expect(refused).toBeInstanceOf(BootstrapRefused);
        expect(yield* b.admin.organisationIdOf(externalOrganisation)).toBeUndefined();
      }),
    ));

  test("the fleet provisioner's owner is created only with a name, and a deactivated owner is refused", () =>
    run(
      Effect.gen(function* () {
        const externalId = newId();
        const organisation = yield* b.ensure((ensure) => ensure.organisation(externalId));
        expect(organisation.created).toBe(true);
        expect(yield* b.ensure((ensure) => ensure.organisation(externalId))).toEqual({
          id: organisation.id,
          created: false,
        });

        const unnamed = yield* Effect.flip(
          b.ensure((ensure) =>
            ensure.owner(organisation.id, {
              command: "auth:provision-fleet",
              displayName: undefined,
              reserved: new Set(),
            }),
          ),
        );
        expect((unnamed as Error).message).toBe(
          "Give the owner's name in the fleet specification.",
        );

        const owned = yield* b.ensure((ensure) =>
          ensure.owner(organisation.id, {
            command: "auth:provision-fleet",
            displayName: "Pat Fleet",
            email: null,
            reserved: new Set(),
          }),
        );
        expect(owned).toMatchObject({
          reactivated: false,
          owner: { displayName: "Pat Fleet", active: true },
          registered: { action: "memberRegistered", entityId: owned.owner.id },
        });

        yield* b.admin.updateMember(owned.owner.id, { active: false });
        const deactivated = yield* Effect.flip(
          b.ensure((ensure) =>
            ensure.owner(organisation.id, {
              command: "auth:provision-fleet",
              displayName: "Pat Fleet",
              reserved: new Set(),
            }),
          ),
        );
        expect((deactivated as Error).message).toBe(
          "The owner Pat Fleet is deactivated. Use auth:owner with --reactivate to restore them before provisioning.",
        );
        expect(yield* b.admin.members(organisation.id)).toContainEqual(
          expect.objectContaining({ id: owned.owner.id, active: false }),
        );
      }),
    ));

  test("auth:owner with reactivate refuses when there is no owner to restore", () =>
    run(
      Effect.gen(function* () {
        const organisation = yield* b.ensure((ensure) => ensure.organisation(newId()));
        const refused = yield* Effect.flip(
          b.ensure((ensure) =>
            ensure.owner(organisation.id, {
              command: "auth:owner",
              reactivate: true,
              displayName: "Ada Lovelace",
              reserved: new Set(),
            }),
          ),
        );
        expect((refused as Error).message).toBe(
          "There is no owner to reactivate. Run without --reactivate to create one.",
        );
      }),
    ));

  test("a rolled-back transaction leaves no organisation or owner behind", () =>
    run(
      Effect.gen(function* () {
        const externalId = newId();
        const failure = yield* Effect.flip(
          b.ensure((ensure) =>
            Effect.gen(function* () {
              const organisation = yield* ensure.organisation(externalId);
              yield* ensure.owner(organisation.id, {
                command: "auth:provision-fleet",
                displayName: "Rolled Back",
                reserved: new Set(),
              });
              return yield* Effect.fail(new Rollback("rolled back"));
            }),
          ),
        );
        expect(failure).toBeInstanceOf(Rollback);
        expect(yield* b.admin.organisationIdOf(externalId)).toBeUndefined();
        expect(yield* b.admin.foreignKeyViolations()).toBe(0);
      }),
    ));
}

describe("owner bootstrap on SQLite", () => cases(sqliteBackend));

describe.skipIf(!testDatabase)("owner bootstrap on PostgreSQL", () => cases(postgresBackend));
