import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Effect, Exit, Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { pairedSubject } from "../src/identity";
import { pairingInvitePrefix, readPairingInvite } from "../src/pairing-invites";
import * as postgres from "../src/schema";
import type { InviteRow, PairingInviteEdits } from "../src/stores/pairing-invite-ops/contract";
import {
  type InviteValues,
  inviteCreated,
  insertPairedPersonWith,
  inviteReplaced,
  issueInviteWith,
  issuerRefusalWith,
  signsInWith,
} from "../src/stores/pairing-invite-ops/policy";
import { pairingInviteEditsPostgres } from "../src/stores/pairing-invite-ops/postgres";
import { pairingInviteEditsSqlite } from "../src/stores/pairing-invite-ops/sqlite";
import { allocatedUsername } from "../src/usernames";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

/**
 * The shared pairing invite operations on a migrated SQLite file and a freshly migrated PostgreSQL
 * database. Each case runs in its own organisations, with fictional people, devices and invites,
 * and each write runs in one transaction that either commits or rolls back.
 */

type PgDb = (typeof Database)["Service"];
type Provider = "pairing" | "workos" | "entra";
type Admin = {
  readonly organisation: (row: {
    id: string;
    provider: Provider;
    externalId: string;
  }) => Effect.Effect<void, unknown>;
  readonly member: (row: MemberSeed) => Effect.Effect<void, unknown>;
  readonly device: (row: DeviceSeed) => Effect.Effect<void, unknown>;
  readonly link: (row: LinkSeed) => Effect.Effect<void, unknown>;
  readonly invite: (row: InviteSeed) => Effect.Effect<void, unknown>;
  readonly revokeDevice: (id: string, at: Date) => Effect.Effect<void, unknown>;
  readonly updateMember: (id: string, patch: MemberPatch) => Effect.Effect<void, unknown>;
  readonly members: () => Effect.Effect<readonly MemberRecord[], unknown>;
  readonly invites: () => Effect.Effect<readonly InviteRecord[], unknown>;
  readonly inviteRecord: (id: string) => Effect.Effect<InviteRecord | undefined, unknown>;
  /** Foreign keys that the database would refuse. PostgreSQL enforces them on every write. */
  readonly foreignKeyViolations: () => Effect.Effect<number, unknown>;
};
type Backend = {
  readonly transaction: <A>(
    work: (edits: PairingInviteEdits) => Effect.Effect<A, unknown>,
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
  readonly email?: string | null;
  readonly tokenRole?: "admin" | "member" | null;
  readonly active?: boolean;
  readonly username?: string | null;
  readonly agentRank?: "crew";
  readonly agentFleet?: string;
  readonly agentModel?: string;
  readonly agentIrcNick?: string;
  readonly registeredById?: string;
};
type MemberPatch = {
  readonly active?: boolean;
  readonly role?: "admin" | "member";
  readonly tokenRole?: "admin" | "member" | null;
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
type LinkSeed = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly provider: "workos" | "entra";
  readonly externalOrganisation: string;
  readonly subject: string;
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
  readonly createdByCredentialId?: string | null;
  readonly issuerAuthority?: "entraAppRole" | "provisioned" | null;
};
type MemberRecord = {
  readonly id: string;
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly role: "admin" | "member";
  readonly tokenRole: "admin" | "member" | null;
  readonly active: boolean;
  readonly username: string | null;
  readonly agentRank: "rearAdmiral" | "captain" | "crew" | null;
};
type InviteRecord = {
  readonly id: string;
  readonly organisationId: string;
  readonly userId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
  readonly redeemedAt: Date | null;
  readonly revokedAt: Date | null;
  readonly createdById: string | null;
  readonly createdByCredentialId: string | null;
  readonly issuerAuthority: "entraAppRole" | "provisioned" | null;
};

/** Ends a transaction without committing it, so that its writes are rolled back. */
class Rollback extends Error {}

const newId = () => randomUUID();
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const day = 86_400_000;
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

const memberColumns = {
  id: postgres.users.id,
  organisationId: postgres.users.organisationId,
  subject: postgres.users.subject,
  displayName: postgres.users.displayName,
  email: postgres.users.email,
  role: postgres.users.role,
  tokenRole: postgres.users.tokenRole,
  active: postgres.users.active,
  username: postgres.users.username,
  agentRank: postgres.users.agentRank,
};

const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
  rows.toSorted((a, b) => a.id.localeCompare(b.id));

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const db = await Effect.runPromise(
    openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)),
  );
  return {
    transaction: (work) => db.transaction((tx) => work(pairingInviteEditsSqlite(tx))),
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
    link: (row) => db.insert(sqlite.memberIdentities).values(row).pipe(Effect.asVoid),
    invite: (row) => db.insert(sqlite.pairingInvites).values(row).pipe(Effect.asVoid),
    revokeDevice: (id, at) =>
      db
        .update(sqlite.agentCredentials)
        .set({ revokedAt: at })
        .where(eq(sqlite.agentCredentials.id, id))
        .pipe(Effect.asVoid),
    updateMember: (id, patch) =>
      db.update(sqlite.users).set(patch).where(eq(sqlite.users.id, id)).pipe(Effect.asVoid),
    members: () =>
      db
        .select({
          id: sqlite.users.id,
          organisationId: sqlite.users.organisationId,
          subject: sqlite.users.subject,
          displayName: sqlite.users.displayName,
          email: sqlite.users.email,
          role: sqlite.users.role,
          tokenRole: sqlite.users.tokenRole,
          active: sqlite.users.active,
          username: sqlite.users.username,
          agentRank: sqlite.users.agentRank,
        })
        .from(sqlite.users)
        .pipe(Effect.map(byId)),
    invites: () =>
      db
        .select({
          id: sqlite.pairingInvites.id,
          organisationId: sqlite.pairingInvites.organisationId,
          userId: sqlite.pairingInvites.userId,
          tokenHash: sqlite.pairingInvites.tokenHash,
          expiresAt: sqlite.pairingInvites.expiresAt,
          redeemedAt: sqlite.pairingInvites.redeemedAt,
          revokedAt: sqlite.pairingInvites.revokedAt,
          createdById: sqlite.pairingInvites.createdById,
          createdByCredentialId: sqlite.pairingInvites.createdByCredentialId,
          issuerAuthority: sqlite.pairingInvites.issuerAuthority,
        })
        .from(sqlite.pairingInvites)
        .pipe(Effect.map(byId)),
    inviteRecord: (id) =>
      db
        .select({
          id: sqlite.pairingInvites.id,
          organisationId: sqlite.pairingInvites.organisationId,
          userId: sqlite.pairingInvites.userId,
          tokenHash: sqlite.pairingInvites.tokenHash,
          expiresAt: sqlite.pairingInvites.expiresAt,
          redeemedAt: sqlite.pairingInvites.redeemedAt,
          revokedAt: sqlite.pairingInvites.revokedAt,
          createdById: sqlite.pairingInvites.createdById,
          createdByCredentialId: sqlite.pairingInvites.createdByCredentialId,
          issuerAuthority: sqlite.pairingInvites.issuerAuthority,
        })
        .from(sqlite.pairingInvites)
        .where(eq(sqlite.pairingInvites.id, id))
        .pipe(Effect.map(([row]) => row)),
    foreignKeyViolations: () =>
      db.$client<{ readonly table: string }>`PRAGMA foreign_key_check`.pipe(
        Effect.map((rows) => rows.length),
      ),
  };
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("pairing_invite_ops");
  const layer = databaseLayer(database.url, 4);
  const withDb = <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) =>
    Effect.flatMap(Database, use).pipe(Effect.provide(layer));
  return {
    transaction: (work) =>
      withDb((db) => db.transaction((tx) => work(pairingInviteEditsPostgres(tx)))),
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
    link: (row) =>
      withDb((db) => db.insert(postgres.memberIdentities).values(row)).pipe(Effect.asVoid),
    invite: (row) =>
      withDb((db) => db.insert(postgres.pairingInvites).values(row)).pipe(Effect.asVoid),
    revokeDevice: (id, at) =>
      withDb((db) =>
        db
          .update(postgres.agentCredentials)
          .set({ revokedAt: at })
          .where(eq(postgres.agentCredentials.id, id)),
      ).pipe(Effect.asVoid),
    updateMember: (id, patch) =>
      withDb((db) => db.update(postgres.users).set(patch).where(eq(postgres.users.id, id))).pipe(
        Effect.asVoid,
      ),
    members: () =>
      withDb((db) => db.select(memberColumns).from(postgres.users)).pipe(Effect.map(byId)),
    invites: () =>
      withDb((db) =>
        db
          .select({
            id: postgres.pairingInvites.id,
            organisationId: postgres.pairingInvites.organisationId,
            userId: postgres.pairingInvites.userId,
            tokenHash: postgres.pairingInvites.tokenHash,
            expiresAt: postgres.pairingInvites.expiresAt,
            redeemedAt: postgres.pairingInvites.redeemedAt,
            revokedAt: postgres.pairingInvites.revokedAt,
            createdById: postgres.pairingInvites.createdById,
            createdByCredentialId: postgres.pairingInvites.createdByCredentialId,
            issuerAuthority: postgres.pairingInvites.issuerAuthority,
          })
          .from(postgres.pairingInvites),
      ).pipe(Effect.map(byId)),
    inviteRecord: (id) =>
      withDb((db) =>
        db
          .select({
            id: postgres.pairingInvites.id,
            organisationId: postgres.pairingInvites.organisationId,
            userId: postgres.pairingInvites.userId,
            tokenHash: postgres.pairingInvites.tokenHash,
            expiresAt: postgres.pairingInvites.expiresAt,
            redeemedAt: postgres.pairingInvites.redeemedAt,
            revokedAt: postgres.pairingInvites.revokedAt,
            createdById: postgres.pairingInvites.createdById,
            createdByCredentialId: postgres.pairingInvites.createdByCredentialId,
            issuerAuthority: postgres.pairingInvites.issuerAuthority,
          })
          .from(postgres.pairingInvites)
          .where(eq(postgres.pairingInvites.id, id)),
      ).pipe(Effect.map(([row]) => row)),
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

  const fresh = (provider: Provider = "pairing") => {
    const row = { id: newId(), provider, externalId: newId() };
    return Effect.map(b.admin.organisation(row), () => row.id);
  };

  const pairedPerson = (
    organisationId: string,
    displayName = "Ada Lovelace",
    options: { role?: "admin" | "member"; reserved?: ReadonlySet<string> } = {},
  ) =>
    b
      .transaction((edits) =>
        insertPairedPersonWith(edits, {
          organisationId,
          displayName,
          email: null,
          role: options.role ?? "member",
          reserved: options.reserved ?? new Set(),
          summary: "Registered for pairing.",
        }),
      )
      .pipe(Effect.map(({ member }) => member));

  const providerPerson = (organisationId: string, role: "admin" | "member" = "member") => {
    const row: MemberSeed = {
      id: newId(),
      organisationId,
      subject: `provider-${newId()}`,
      displayName: "Provider person",
      role,
    };
    return Effect.map(b.admin.member(row), () => row);
  };

  const device = (organisationId: string, userId: string) => {
    const row: DeviceSeed = {
      id: newId(),
      organisationId,
      userId,
      fingerprint: sha(newId()),
      algorithm: "EdDSA",
      certificate: `certificate-${newId()}`,
      publicKey: `public-key-${newId()}`,
      scopes: ["api"],
    };
    return Effect.map(b.admin.device(row), () => row.id);
  };

  const issue = (organisationId: string, userId: string, extra: Partial<InviteValues> = {}) =>
    b.transaction((edits) =>
      issueInviteWith(edits, { organisationId, userId, lifetime: 3600, ...extra }),
    );

  const signsIn = (
    person: { readonly id: string; readonly organisationId: string; readonly subject: string },
    workosSignInDisabled: boolean,
  ) => b.transaction((edits) => signsInWith(edits, person, workosSignInDisabled));

  const refusal = (invite: InviteRow, entraAdminRole: string | null) =>
    b.transaction((edits) => issuerRefusalWith(edits, invite, entraAdminRole));

  test("a paired person has a username, the pairing subject and registration audit fields", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const { member, registered } = yield* b.transaction((edits) =>
          insertPairedPersonWith(edits, {
            organisationId,
            displayName: "Ada Lovelace",
            email: null,
            role: "member",
            reserved: new Set(),
            summary: "Registered for pairing.",
          }),
        );
        expect(member).toMatchObject({
          organisationId,
          displayName: "Ada Lovelace",
          role: "member",
          tokenRole: null,
          active: true,
          subject: pairedSubject(member.id),
        });
        expect(member.username).toMatch(allocatedUsername);
        expect(member.id).toBe(registered.entityId);
        expect(registered).toEqual({
          action: "memberRegistered",
          entityType: "Member",
          entityId: registered.entityId,
          summary: "Registered for pairing.",
          changes: { provider: "pairing", role: "member", username: member.username! },
        });
        expect(yield* b.admin.members()).toContainEqual(
          expect.objectContaining({ id: member.id, username: member.username }),
        );
      }),
    ));

  test("usernames are unique within an organisation and skip names that are reserved", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const first = yield* pairedPerson(organisationId);
        const second = yield* pairedPerson(organisationId);
        expect(second.username).not.toBe(first.username);
        const third = yield* pairedPerson(organisationId, "Ada Lovelace", {
          reserved: new Set([second.username!]),
        });
        expect(third.username).not.toBe(second.username);
        expect(third.username).toMatch(allocatedUsername);
      }),
    ));

  test("the same name takes the same username in another organisation", () =>
    run(
      Effect.gen(function* () {
        const first = yield* fresh();
        const second = yield* fresh();
        const inFirst = yield* pairedPerson(first);
        const inSecond = yield* pairedPerson(second);
        expect(inSecond.username).toBe(inFirst.username);
      }),
    ));

  test("the store's clock is the database's", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const now = yield* b.transaction((edits) => edits.now(organisationId));
        expect(Math.abs(now.getTime() - Date.now())).toBeLessThan(5000);
      }),
    ));

  test("an invite is stored by the hash of its token and expires after its lifetime", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        const before = Date.now();
        const { invite, token, revokedInvites } = yield* issue(organisationId, member.id, {
          lifetime: 900,
        });
        const after = Date.now();
        const read = readPairingInvite(token);
        expect(token.startsWith(pairingInvitePrefix)).toBe(true);
        expect(read?.id).toBe(invite.id);
        expect(invite.tokenHash).toBe(read!.hash.toString("hex"));
        expect(invite).toMatchObject({
          organisationId,
          userId: member.id,
          createdById: null,
          createdByCredentialId: null,
          issuerAuthority: null,
          redeemedAt: null,
          revokedAt: null,
        });
        expect(invite.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 900_000 - 2000);
        expect(invite.expiresAt.getTime()).toBeLessThanOrEqual(after + 900_000 + 2000);
        expect(revokedInvites).toEqual([]);
        expect(yield* b.admin.inviteRecord(invite.id)).toMatchObject({
          tokenHash: read!.hash.toString("hex"),
          expiresAt: invite.expiresAt,
        });
      }),
    ));

  test("an explicit instant dates both the expiry and the revocation of pending invites", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        const instant = new Date(Date.UTC(2030, 0, 1, 0, 0, 0, 123));
        const expiresBeforeInstant = newId();
        const expiresAtInstant = newId();
        const expiresAfterInstant = newId();
        yield* b.admin.invite({
          id: expiresBeforeInstant,
          organisationId,
          userId: member.id,
          tokenHash: sha(expiresBeforeInstant),
          expiresAt: new Date(instant.getTime() - 1),
        });
        yield* b.admin.invite({
          id: expiresAtInstant,
          organisationId,
          userId: member.id,
          tokenHash: sha(expiresAtInstant),
          expiresAt: instant,
        });
        yield* b.admin.invite({
          id: expiresAfterInstant,
          organisationId,
          userId: member.id,
          tokenHash: sha(expiresAfterInstant),
          expiresAt: new Date(instant.getTime() + 1),
        });
        const { invite, revokedInvites } = yield* issue(organisationId, member.id, {
          now: instant,
        });
        expect(revokedInvites).toEqual([{ id: expiresAfterInstant }]);
        expect(invite.expiresAt).toEqual(new Date(instant.getTime() + 3600 * 1000));
        expect(yield* b.admin.inviteRecord(expiresBeforeInstant)).toMatchObject({
          revokedAt: null,
        });
        expect(yield* b.admin.inviteRecord(expiresAtInstant)).toMatchObject({
          revokedAt: null,
        });
        expect(yield* b.admin.inviteRecord(expiresAfterInstant)).toMatchObject({
          revokedAt: instant,
        });
      }),
    ));

  test("a newer invite replaces the pending one, which is revoked and audited", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        const first = yield* issue(organisationId, member.id);
        const second = yield* issue(organisationId, member.id);
        expect(second.revokedInvites).toEqual([{ id: first.invite.id }]);
        expect((yield* b.admin.inviteRecord(first.invite.id))?.revokedAt).toBeInstanceOf(Date);
        expect((yield* b.admin.inviteRecord(second.invite.id))?.revokedAt).toBeNull();
        expect(inviteReplaced(first.invite.id, member.id)).toEqual({
          action: "pairingInviteRevoked",
          entityType: "PairingInvite",
          entityId: first.invite.id,
          summary: "Revoked a pending pairing invite: a newer one replaces it.",
          changes: { memberId: member.id },
        });
        expect(inviteCreated(second.invite, member.id, "Issued a pairing invite.")).toEqual({
          action: "pairingInviteCreated",
          entityType: "PairingInvite",
          entityId: second.invite.id,
          summary: "Issued a pairing invite.",
          changes: {
            memberId: member.id,
            expiresAt: expect.any(String),
            createdByDeviceId: null,
          },
        });
      }),
    ));

  test("a replacement matches the person and organisation whatever the case of their IDs", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        const first = yield* issue(organisationId, member.id);
        const second = yield* issue(organisationId.toUpperCase(), member.id.toUpperCase());
        expect(second.revokedInvites).toEqual([{ id: first.invite.id }]);
        expect((yield* b.admin.inviteRecord(first.invite.id))?.revokedAt).toBeInstanceOf(Date);
      }),
    ));

  test("expired, redeemed and revoked invites, and invites of other people, are left as they are", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const elsewhere = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        const colleague = yield* pairedPerson(organisationId, "Bea Bird");
        const stranger = yield* pairedPerson(elsewhere, "Cy Other");
        const past = new Date(Date.now() - day);
        const future = new Date(Date.now() + day);
        const seeds: InviteSeed[] = [
          {
            id: newId(),
            organisationId,
            userId: member.id,
            tokenHash: sha("expired"),
            expiresAt: past,
          },
          {
            id: newId(),
            organisationId,
            userId: member.id,
            tokenHash: sha("redeemed"),
            expiresAt: future,
            redeemedAt: past,
          },
          {
            id: newId(),
            organisationId,
            userId: member.id,
            tokenHash: sha("revoked"),
            expiresAt: future,
            revokedAt: past,
          },
          {
            id: newId(),
            organisationId,
            userId: colleague.id,
            tokenHash: sha("colleague"),
            expiresAt: future,
          },
          {
            id: newId(),
            organisationId: elsewhere,
            userId: stranger.id,
            tokenHash: sha("stranger"),
            expiresAt: future,
          },
        ];
        for (const seed of seeds) yield* b.admin.invite(seed);
        const { revokedInvites } = yield* issue(organisationId, member.id);
        expect(revokedInvites).toEqual([]);
        const after = new Map((yield* b.admin.invites()).map((row) => [row.id, row]));
        for (const seed of seeds) {
          const row = after.get(seed.id);
          expect(row?.revokedAt ?? null).toEqual(seed.revokedAt ?? null);
          expect(row?.redeemedAt ?? null).toEqual(seed.redeemedAt ?? null);
        }
      }),
    ));

  test("a rolled-back transaction leaves no person, invite or replacement behind", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        const pending = yield* issue(organisationId, member.id);
        const membersBefore = yield* b.admin.members();
        const invitesBefore = yield* b.admin.invites();
        const failure = yield* Effect.flip(
          b.transaction((edits) =>
            Effect.gen(function* () {
              const { member: created } = yield* insertPairedPersonWith(edits, {
                organisationId,
                displayName: "Dee Dash",
                email: null,
                role: "member",
                reserved: new Set(),
                summary: "Registered for pairing.",
              });
              yield* issueInviteWith(edits, { organisationId, userId: member.id, lifetime: 3600 });
              yield* issueInviteWith(edits, { organisationId, userId: created.id, lifetime: 3600 });
              return yield* Effect.fail(new Rollback("rolled back"));
            }),
          ),
        );
        expect(failure).toBeInstanceOf(Rollback);
        expect(yield* b.admin.members()).toEqual(membersBefore);
        expect(yield* b.admin.invites()).toEqual(invitesBefore);
        expect((yield* b.admin.inviteRecord(pending.invite.id))?.revokedAt).toBeNull();
        expect(yield* b.admin.foreignKeyViolations()).toBe(0);
      }),
    ));

  test("a paired person signs in only while they have a device that was never revoked", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        expect(yield* signsIn(member, false)).toBe(false);
        const credential = yield* device(organisationId, member.id);
        expect(yield* signsIn(member, false)).toBe(true);
        expect(
          yield* b.transaction((edits) =>
            edits.activeDevice(organisationId.toUpperCase(), member.id.toUpperCase()),
          ),
        ).toBe(true);
        yield* b.admin.revokeDevice(credential, new Date());
        expect(yield* signsIn(member, false)).toBe(false);
      }),
    ));

  test("a linked account signs a person in, and a WorkOS link counts only while WorkOS sign-in is enabled", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const member = yield* pairedPerson(organisationId);
        yield* b.admin.link({
          id: newId(),
          organisationId,
          userId: member.id,
          provider: "workos",
          externalOrganisation: newId(),
          subject: newId(),
        });
        expect(yield* signsIn(member, false)).toBe(true);
        expect(yield* signsIn(member, true)).toBe(false);
        expect(
          yield* b.transaction((edits) =>
            edits.linkedAccount(organisationId.toUpperCase(), member.id.toUpperCase(), false),
          ),
        ).toBe(true);
        yield* b.admin.link({
          id: newId(),
          organisationId,
          userId: member.id,
          provider: "entra",
          externalOrganisation: newId(),
          subject: newId(),
        });
        expect(yield* signsIn(member, true)).toBe(true);
      }),
    ));

  test("with WorkOS sign-in disabled, only a WorkOS organisation's people without another way in are refused", () =>
    run(
      Effect.gen(function* () {
        const workos = yield* fresh("workos");
        const entra = yield* fresh("entra");
        const pairing = yield* fresh();
        const workosPerson = yield* providerPerson(workos);
        const entraPerson = yield* providerPerson(entra);
        const pairingPerson = yield* providerPerson(pairing);
        expect(
          yield* b.transaction((edits) => edits.organisationProvider(workos.toUpperCase())),
        ).toBe("workos");
        expect(
          yield* b.transaction((edits) => edits.organisationProvider(newId())),
        ).toBeUndefined();
        expect(yield* signsIn(workosPerson, false)).toBe(true);
        expect(yield* signsIn(workosPerson, true)).toBe(false);
        expect(yield* signsIn(entraPerson, true)).toBe(true);
        expect(yield* signsIn(pairingPerson, true)).toBe(true);
        const pairedInWorkos = yield* pairedPerson(workos, "Fay Fern");
        expect(yield* signsIn(pairedInWorkos, true)).toBe(false);
        yield* device(workos, pairedInWorkos.id);
        expect(yield* signsIn(pairedInWorkos, true)).toBe(true);
      }),
    ));

  test("an invite issued from the invitee's own device is refused only once that device is revoked", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const bea = yield* pairedPerson(organisationId, "Bea Bird");
        const beaDevice = yield* device(organisationId, bea.id);
        const { invite } = yield* issue(organisationId, bea.id, {
          createdById: bea.id,
          createdByCredentialId: beaDevice,
        });
        expect(yield* refusal(invite, null)).toBeUndefined();
        yield* b.admin.revokeDevice(beaDevice, new Date());
        expect(yield* refusal(invite, null)).toBe("issuing device");
      }),
    ));

  test("an administrator's invite is refused when its issuing device is revoked, or the issuer is deactivated", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const ada = yield* pairedPerson(organisationId, "Ada Lovelace", { role: "admin" });
        const bea = yield* pairedPerson(organisationId, "Bea Bird");
        const adaDevice = yield* device(organisationId, ada.id);
        const { invite } = yield* issue(organisationId, bea.id, {
          createdById: ada.id,
          createdByCredentialId: adaDevice,
          issuerAuthority: "provisioned",
        });
        expect(yield* refusal(invite, null)).toBeUndefined();
        yield* b.admin.revokeDevice(adaDevice, new Date());
        expect(yield* refusal(invite, null)).toBe("issuing device");

        const otherDevice = yield* device(organisationId, ada.id);
        const { invite: viaOther } = yield* issue(organisationId, bea.id, {
          createdById: ada.id,
          createdByCredentialId: otherDevice,
          issuerAuthority: "provisioned",
        });
        expect(yield* refusal(viaOther, null)).toBeUndefined();
        yield* b.admin.updateMember(ada.id, { active: false });
        expect(yield* refusal(viaOther, null)).toBe("issuer");
      }),
    ));

  test("an agent cannot be the issuer of an invite", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const ada = yield* pairedPerson(organisationId, "Ada Lovelace", { role: "admin" });
        const bea = yield* pairedPerson(organisationId, "Bea Bird");
        const crew: MemberSeed = {
          id: newId(),
          organisationId,
          subject: `agent-${newId()}`,
          ...agentNameValues({ name: "Crew" }),
          role: "member",
          agentRank: "crew",
          agentFleet: "fleet-a",
          agentModel: "model-a",
          agentIrcNick: "crewnick",
          username: "crewnick",
          registeredById: ada.id,
        };
        yield* b.admin.member(crew);
        const { invite } = yield* issue(organisationId, bea.id, {
          createdById: crew.id,
          issuerAuthority: "provisioned",
        });
        expect(yield* refusal(invite, null)).toBe("issuer");
      }),
    ));

  test("a provisioned administrator's invite stands while they are an administrator", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const ada = yield* pairedPerson(organisationId, "Ada Lovelace", { role: "admin" });
        const bea = yield* pairedPerson(organisationId, "Bea Bird");
        const adaDevice = yield* device(organisationId, ada.id);
        const { invite } = yield* issue(organisationId, bea.id, {
          createdById: ada.id,
          createdByCredentialId: adaDevice,
          issuerAuthority: "provisioned",
        });
        expect(yield* refusal(invite, null)).toBeUndefined();
        yield* b.admin.updateMember(ada.id, { role: "member" });
        expect(yield* refusal(invite, null)).toBe("issuer role");
      }),
    ));

  test("the administrator role ceilings apply with ENTRA_ADMIN_ROLE as the invite's authority records it", () =>
    run(
      Effect.gen(function* () {
        const organisationId = yield* fresh();
        const ada = yield* pairedPerson(organisationId, "Ada Lovelace", { role: "admin" });
        const bea = yield* pairedPerson(organisationId, "Bea Bird");
        const adaDevice = yield* device(organisationId, ada.id);
        const cases: ReadonlyArray<
          readonly [
            "admin" | "member" | null,
            "entraAppRole" | "provisioned",
            string | null,
            "issuer role" | undefined,
          ]
        > = [
          ["member", "provisioned", "Admins", "issuer role"],
          [null, "provisioned", "Admins", undefined],
          ["admin", "provisioned", "Admins", undefined],
          ["member", "provisioned", null, undefined],
          ["admin", "entraAppRole", "Admins", undefined],
          ["member", "entraAppRole", "Admins", "issuer role"],
          [null, "entraAppRole", "Admins", "issuer role"],
          ["admin", "entraAppRole", null, "issuer role"],
        ];
        for (const [tokenRole, issuerAuthority, entraAdminRole, expected] of cases) {
          yield* b.admin.updateMember(ada.id, { tokenRole });
          const { invite } = yield* issue(organisationId, bea.id, {
            createdById: ada.id,
            createdByCredentialId: adaDevice,
            issuerAuthority,
          });
          expect(yield* refusal(invite, entraAdminRole)).toBe(expected);
        }
      }),
    ));
}

describe("pairing invite operations on SQLite", () => cases(sqliteBackend));

describe.skipIf(!testDatabase)("pairing invite operations on PostgreSQL", () =>
  cases(postgresBackend),
);
