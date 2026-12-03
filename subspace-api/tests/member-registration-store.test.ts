import { agentNameValues } from "../src/db/sqlite-agent-name";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { and, eq } from "drizzle-orm";
import { Effect, Exit, Scope } from "effect";
import type { PrincipalIdentity, SignInClaims, VerifiedIdentity } from "../src/auth";
import type { Provider } from "../src/config";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import {
  applyTokenRole as applyTokenRoleRegistered,
  provisionMember as provisionRegistered,
  signedInMember as signInRegistered,
} from "../src/registration";
import * as postgres from "../src/schema";
import type { MemberRegistrationStore } from "../src/stores/member-registration/contract";
import {
  applyTokenRole as changeTokenRole,
  provisionMember as provision,
  type SignInPolicy,
  signedInMember as signIn,
} from "../src/stores/member-registration/policy";
import { memberRegistrationPostgres } from "../src/stores/member-registration/postgres";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { memberRegistrationSqlite } from "../src/stores/member-registration/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

// Member registration on a migrated SQLite file and a fresh migrated PostgreSQL database, with the
// same fictional tenants, people, links, invites and failures on each. Every scenario uses its own
// tenant, so the scenarios share one database.

type Run = <A, E>(use: (store: MemberRegistrationStore) => Effect.Effect<A, E>) => Promise<A>;
type Role = "admin" | "member";

interface Person {
  readonly organisationId: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role?: Role;
  readonly tokenRole?: Role | null;
  readonly active?: boolean;
  readonly username?: string | null;
}

interface Link {
  readonly organisationId: string;
  readonly userId: string;
  readonly externalOrganisation: string;
  readonly subject: string;
}

interface Invite {
  readonly organisationId: string;
  readonly issuerId: string;
  readonly userId: string;
  readonly expiresAt?: Date;
  readonly redeemedAt?: Date;
  readonly revokedAt?: Date;
}

interface MemberRecord {
  readonly id: string;
  readonly subject: string;
  readonly displayName: string;
  readonly email: string | null;
  readonly role: Role;
  readonly tokenRole: Role | null;
  readonly active: boolean;
  readonly username: string | null;
  readonly agentRank: string | null;
}

interface InviteRecord {
  readonly id: string;
  readonly userId: string;
  readonly revoked: boolean;
}

interface AuditRecord {
  readonly action: string;
  readonly entityId: string | null;
  readonly actorType: string;
  readonly actorId: string | null;
  readonly actorDisplayName: string | null;
  readonly source: string;
  readonly changes: Record<string, unknown>;
}

interface Backend {
  readonly run: Run;
  /** Independent connections, so that competing registrations race for real. */
  readonly runners: (count: number) => Promise<readonly Run[]>;
  readonly seedOrganisation: (provider: Provider, externalId: string) => Promise<string>;
  readonly seedPerson: (person: Person) => Promise<string>;
  readonly seedAgent: (
    organisationId: string,
    registeredById: string,
    nick: string,
  ) => Promise<{ id: string; subject: string }>;
  readonly seedLink: (link: Link) => Promise<void>;
  readonly seedInvite: (invite: Invite) => Promise<string>;
  readonly organisationCount: (externalId: string) => Promise<number>;
  readonly members: (externalId: string) => Promise<MemberRecord[]>;
  readonly invites: (issuerId: string) => Promise<InviteRecord[]>;
  readonly audits: (externalId: string, action: string) => Promise<AuditRecord[]>;
  /** Makes every audit row of `action` fail, so that the transaction writing it rolls back. */
  readonly failAudit: (action: string) => Promise<void>;
  readonly restoreAudit: () => Promise<void>;
  readonly close: () => Promise<void>;
}

const policy = (overrides: Partial<SignInPolicy> = {}): SignInPolicy => ({
  autoRegister: new Set<Provider>(["entra"]),
  entraAdminRole: null,
  reservedUsernames: new Set(),
  registerGuests: false,
  ...overrides,
});
const adminRole = "Subspace.Admin";
const adminPolicy = () => policy({ entraAdminRole: adminRole });

const entra = (tenant: string, subject: string, claims: Partial<SignInClaims> = {}) =>
  ({
    provider: "entra",
    externalOrganisation: tenant,
    subject,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    claims: { roles: [], ...claims },
  }) satisfies VerifiedIdentity;
const account = (tenant: string, subject: string) =>
  ({ provider: "entra", externalOrganisation: tenant, subject }) satisfies PrincipalIdentity;
const profile = (displayName: string, email: string | null = null) => ({ displayName, email });
const hour = 3600_000;
const future = () => new Date(Date.now() + hour);
const past = () => new Date(Date.now() - hour);
const randomUuid = () => crypto.randomUUID();
const digest = () => Bun.SHA256.hash(crypto.randomUUID(), "hex");

/** The text of an error and of the causes that its driver wrapped around the database's own. */
const messages = (error: unknown): string =>
  error instanceof Error
    ? [error.message, error.cause ? messages(error.cause) : ""].join(" ")
    : String(error);

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error,
  );

function storeTests(open: () => Promise<Backend>) {
  let backend: Backend;
  beforeAll(async () => {
    backend = await open();
  });
  afterAll(async () => {
    await backend?.close();
  });

  test("registers an unknown person once, with a username and an audit row, and signs them in again", async () => {
    const tenant = randomUuid();
    const subject = randomUuid();
    const identity = entra(tenant, subject, {
      givenName: "Tamsin",
      familyName: "Quarrie",
      name: "Tamsin Quarrie",
    });
    const first = await backend.run((store) => signIn(store, identity, policy()));
    const again = await backend.run((store) => signIn(store, identity, policy()));
    expect(first).toMatchObject({ subject, username: "tamsin", role: "member", active: true });
    expect(again?.id).toBe(first?.id);
    expect(await backend.members(tenant)).toEqual([
      expect.objectContaining({ id: first!.id, username: "tamsin", tokenRole: null }),
    ]);
    expect(await backend.audits(tenant, "memberRegistered")).toEqual([
      {
        action: "memberRegistered",
        entityId: first!.id,
        actorType: "human",
        actorId: first!.id,
        actorDisplayName: "Tamsin Quarrie",
        source: "rest",
        changes: { provider: "entra", role: "member", username: "tamsin" },
      },
    ]);
  });

  test("two competing first sign-ins of one person leave one member and one registration", async () => {
    const tenant = randomUuid();
    const identity = entra(tenant, randomUuid(), { name: "Ola Vance" });
    const [first, second] = await Promise.all(
      (await backend.runners(2)).map((run) => run((store) => signIn(store, identity, policy()))),
    );
    expect(first?.id).toBeDefined();
    expect(second?.id).toBe(first?.id);
    expect(await backend.members(tenant)).toHaveLength(1);
    expect(await backend.audits(tenant, "memberRegistered")).toHaveLength(1);
    expect(await backend.organisationCount(tenant)).toBe(1);
  });

  test("people who share a first name get different usernames while they race", async () => {
    const tenant = randomUuid();
    const surnames = ["Quarrie", "Brackwater", "Kestle", "Lisle"];
    const runs = await backend.runners(surnames.length);
    const people = await Promise.all(
      surnames.map((surname, index) =>
        runs[index]!((store) =>
          signIn(
            store,
            entra(tenant, randomUuid(), { givenName: "Tamsin", familyName: surname }),
            policy(),
          ),
        ),
      ),
    );
    const names = people.map((person) => person!.username!);
    expect(new Set(names).size).toBe(surnames.length);
    expect(names.filter((name) => name === "tamsin")).toHaveLength(1);
    names.forEach((name, index) => {
      if (name !== "tamsin")
        expect(`tamsin${surnames[index]!.toLowerCase()}`.startsWith(name)).toBe(true);
    });
  });

  test("a reserved username is never allocated", async () => {
    const tenant = randomUuid();
    const member = await backend.run((store) =>
      signIn(
        store,
        entra(tenant, randomUuid(), { name: "Ada Lovelace" }),
        policy({ reservedUsernames: new Set(["ada"]) }),
      ),
    );
    expect(member).toMatchObject({ username: "adal" });
  });

  test("a guest is registered only when the operator allows guests", async () => {
    const tenant = randomUuid();
    const identity = entra(tenant, randomUuid(), { guest: true, name: "Gil Guest" });
    expect(await backend.run((store) => signIn(store, identity, policy()))).toBeUndefined();
    expect(await backend.organisationCount(tenant)).toBe(0);
    expect(await backend.members(tenant)).toEqual([]);
    const registered = await backend.run((store) =>
      signIn(store, identity, policy({ registerGuests: true })),
    );
    expect(registered).toMatchObject({ username: "gil", role: "member" });
  });

  test("a provider that does not auto-register refuses an unknown person", async () => {
    const tenant = randomUuid();
    const identity = entra(tenant, randomUuid(), { name: "Nia Noyes" });
    expect(
      await backend.run((store) => signIn(store, identity, policy({ autoRegister: new Set() }))),
    ).toBeUndefined();
    expect(await backend.organisationCount(tenant)).toBe(0);
  });

  test("a provider organisation linked into another organisation registers nobody, and its linked accounts sign in as their member", async () => {
    const hub = await backend.seedOrganisation("pairing", `hub-${randomUuid()}`);
    const bea = await backend.seedPerson({
      organisationId: hub,
      subject: "bea-sub",
      displayName: "Bea Bridge",
    });
    const tenant = randomUuid();
    await backend.seedLink({
      organisationId: hub,
      userId: bea,
      externalOrganisation: tenant,
      subject: "bea-entra",
    });
    expect(
      await backend.run((store) => signIn(store, entra(tenant, "stranger-sub"), policy())),
    ).toBeUndefined();
    expect(await backend.organisationCount(tenant)).toBe(0);
    expect(
      await backend.run((store) => signIn(store, entra(tenant, "bea-entra"), policy())),
    ).toMatchObject({ id: bea, role: "member" });
    expect(await backend.organisationCount(tenant)).toBe(0);
  });

  test("removing the administrator role revokes the invites the person issued for others, once, and audits each change", async () => {
    const tenant = randomUuid();
    const orgId = await backend.seedOrganisation("entra", tenant);
    const adminSubject = randomUuid();
    const admin = await backend.run((store) =>
      signIn(store, entra(tenant, adminSubject, { roles: [adminRole] }), adminPolicy()),
    );
    expect(admin).toMatchObject({ role: "admin", tokenRole: "admin" });
    const person = await backend.seedPerson({
      organisationId: orgId,
      subject: randomUuid(),
      displayName: "Pell Person",
    });
    const forPerson = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin!.id,
      userId: person,
      expiresAt: future(),
    });
    const own = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin!.id,
      userId: admin!.id,
      expiresAt: future(),
    });
    const expired = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin!.id,
      userId: person,
      expiresAt: past(),
    });
    const redeemed = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin!.id,
      userId: person,
      expiresAt: future(),
      redeemedAt: new Date(),
    });
    const withdrawn = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin!.id,
      userId: person,
      expiresAt: future(),
      revokedAt: past(),
    });
    const colleague = await backend.seedPerson({
      organisationId: orgId,
      subject: randomUuid(),
      displayName: "Cal Colleague",
    });
    const foreign = await backend.seedInvite({
      organisationId: orgId,
      issuerId: colleague,
      userId: person,
      expiresAt: future(),
    });

    const demoted = await backend.run((store) =>
      signIn(store, entra(tenant, adminSubject), adminPolicy()),
    );
    expect(demoted).toMatchObject({ id: admin!.id, role: "member" });
    const byId = new Map((await backend.invites(admin!.id)).map((invite) => [invite.id, invite]));
    expect(byId.get(forPerson)?.revoked).toBe(true);
    expect(byId.get(own)?.revoked).toBe(false);
    expect(byId.get(expired)?.revoked).toBe(false);
    expect(byId.get(redeemed)?.revoked).toBe(false);
    expect(byId.get(withdrawn)?.revoked).toBe(true);
    expect((await backend.invites(colleague)).find((row) => row.id === foreign)?.revoked).toBe(
      false,
    );
    expect(await backend.audits(tenant, "pairingInviteRevoked")).toEqual([
      {
        action: "pairingInviteRevoked",
        entityId: forPerson,
        actorType: "human",
        actorId: admin!.id,
        actorDisplayName: expect.any(String),
        source: "rest",
        changes: { memberId: person, issuerId: admin!.id },
      },
    ]);
    expect(await backend.audits(tenant, "memberRoleChanged")).toEqual([
      expect.objectContaining({
        entityId: admin!.id,
        changes: { from: "admin", to: "member", source: "entraAppRole" },
      }),
    ]);

    // A role already recorded is not written again.
    await backend.run((store) => signIn(store, entra(tenant, adminSubject), adminPolicy()));
    expect(await backend.audits(tenant, "memberRoleChanged")).toHaveLength(1);
    expect(await backend.audits(tenant, "pairingInviteRevoked")).toHaveLength(1);
  });

  test("a role change whose invite revocation cannot be audited changes neither the role nor the invites", async () => {
    const tenant = randomUuid();
    const orgId = await backend.seedOrganisation("entra", tenant);
    const adminSubject = randomUuid();
    const admin = await backend.run((store) =>
      signIn(store, entra(tenant, adminSubject, { roles: [adminRole] }), adminPolicy()),
    );
    const person = await backend.seedPerson({
      organisationId: orgId,
      subject: randomUuid(),
      displayName: "Pell Person",
    });
    const forPerson = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin!.id,
      userId: person,
    });
    await backend.failAudit("pairingInviteRevoked");
    try {
      const error = await failure(
        backend.run((store) => signIn(store, entra(tenant, adminSubject), adminPolicy())),
      );
      expect(messages(error)).toContain("forced audit failure");
      expect((await backend.members(tenant)).find((row) => row.id === admin!.id)?.tokenRole).toBe(
        "admin",
      );
      expect((await backend.invites(admin!.id)).find((row) => row.id === forPerson)?.revoked).toBe(
        false,
      );
      expect(await backend.audits(tenant, "memberRoleChanged")).toEqual([]);
    } finally {
      await backend.restoreAudit();
    }
  });

  test("applying a token role directly writes nothing for an unchanged role, and a demotion revokes the invites", async () => {
    const tenant = randomUuid();
    const orgId = await backend.seedOrganisation("entra", tenant);
    const adminSubject = randomUuid();
    const admin = await backend.run((store) =>
      signIn(store, entra(tenant, adminSubject, { roles: [adminRole] }), adminPolicy()),
    );
    const person = await backend.seedPerson({
      organisationId: orgId,
      subject: randomUuid(),
      displayName: "Pell Person",
    });
    const forPerson = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin!.id,
      userId: person,
    });
    const kept = await backend.run((store) => changeTokenRole(store, admin!, "admin"));
    expect(kept).toMatchObject({ id: admin!.id, tokenRole: "admin" });
    expect(await backend.audits(tenant, "memberRoleChanged")).toEqual([]);
    const demoted = await backend.run((store) => changeTokenRole(store, admin!, "member"));
    expect(demoted).toMatchObject({ id: admin!.id, tokenRole: "member" });
    expect((await backend.invites(admin!.id)).find((row) => row.id === forPerson)?.revoked).toBe(
      true,
    );
  });

  test("a registration whose audit cannot be written leaves no member and no organisation", async () => {
    const tenant = randomUuid();
    await backend.failAudit("memberRegistered");
    try {
      const error = await failure(
        backend.run((store) =>
          signIn(store, entra(tenant, randomUuid(), { name: "Quin Quarrel" }), policy()),
        ),
      );
      expect(messages(error)).toContain("forced audit failure");
      expect(await backend.organisationCount(tenant)).toBe(0);
      expect(await backend.members(tenant)).toEqual([]);
    } finally {
      await backend.restoreAudit();
    }
  });

  test("an active member without a username is given one, audited once, and an inactive one is given none", async () => {
    const tenant = randomUuid();
    const orgId = await backend.seedOrganisation("entra", tenant);
    const activeSubject = randomUuid();
    const inactiveSubject = randomUuid();
    const active = await backend.seedPerson({
      organisationId: orgId,
      subject: activeSubject,
      displayName: "Gil Guest",
      username: null,
    });
    const inactive = await backend.seedPerson({
      organisationId: orgId,
      subject: inactiveSubject,
      displayName: "Ivo Idle",
      username: null,
      active: false,
    });
    expect(
      await backend.run((store) => signIn(store, entra(tenant, activeSubject), policy())),
    ).toMatchObject({
      id: active,
      username: "gil",
    });
    expect(
      await backend.run((store) => signIn(store, entra(tenant, inactiveSubject), policy())),
    ).toMatchObject({
      id: inactive,
      username: null,
      active: false,
    });
    expect(await backend.audits(tenant, "usernameAllocated")).toEqual([
      {
        action: "usernameAllocated",
        entityId: active,
        actorType: "human",
        actorId: active,
        actorDisplayName: "Gil Guest",
        source: "rest",
        changes: { username: "gil" },
      },
    ]);
    await backend.run((store) => signIn(store, entra(tenant, activeSubject), policy()));
    expect(await backend.audits(tenant, "usernameAllocated")).toHaveLength(1);
  });

  test("the membership command saves a new person with a username and keeps it when saved again", async () => {
    const tenant = randomUuid();
    const identity = account(tenant, randomUuid());
    const created = await backend.run((store) =>
      provision(store, identity, profile("Hal Ruddock"), "member"),
    );
    expect(created).toMatchObject({
      username: "hal",
      role: "member",
      active: true,
      displayName: "Hal Ruddock",
    });
    const saved = await backend.run((store) =>
      provision(store, identity, profile("Hal R. Ruddock", "hal@example.com"), "admin"),
    );
    expect(saved).toMatchObject({
      id: created.id,
      username: "hal",
      displayName: "Hal R. Ruddock",
      email: "hal@example.com",
      role: "admin",
      active: true,
    });
    expect(await backend.members(tenant)).toHaveLength(1);
  });

  test("the membership command revokes the invites an administrator issued when it demotes or deactivates them", async () => {
    const tenant = randomUuid();
    const orgId = await backend.seedOrganisation("entra", tenant);
    const adminIdentity = account(tenant, randomUuid());
    const admin = await backend.run((store) =>
      provision(store, adminIdentity, profile("Ada Admin"), "admin"),
    );
    const person = await backend.seedPerson({
      organisationId: orgId,
      subject: randomUuid(),
      displayName: "Pell Person",
    });
    const forPerson = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin.id,
      userId: person,
    });
    const own = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin.id,
      userId: admin.id,
    });

    // Saving an administrator as one changes nothing.
    await backend.run((store) => provision(store, adminIdentity, profile("Ada Admin"), "admin"));
    expect((await backend.invites(admin.id)).find((row) => row.id === forPerson)?.revoked).toBe(
      false,
    );

    await backend.run((store) => provision(store, adminIdentity, profile("Ada Admin"), "member"));
    const afterDemotion = new Map((await backend.invites(admin.id)).map((row) => [row.id, row]));
    expect(afterDemotion.get(forPerson)?.revoked).toBe(true);
    expect(afterDemotion.get(own)?.revoked).toBe(false);
    expect(await backend.audits(tenant, "pairingInviteRevoked")).toEqual([
      {
        action: "pairingInviteRevoked",
        entityId: forPerson,
        actorType: "integration",
        actorId: null,
        actorDisplayName: "Membership command",
        source: "cli",
        changes: { memberId: person, issuerId: admin.id },
      },
    ]);

    await backend.run((store) => provision(store, adminIdentity, profile("Ada Admin"), "admin"));
    const again = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin.id,
      userId: person,
    });
    await backend.run((store) =>
      provision(store, adminIdentity, profile("Ada Admin"), "admin", false),
    );
    expect((await backend.invites(admin.id)).find((row) => row.id === again)?.revoked).toBe(true);
    expect(await backend.audits(tenant, "pairingInviteRevoked")).toHaveLength(2);
  });

  test("the membership command refuses an agent's subject, a linked account, a new person of a bound organisation and a key-only subject, changing nothing", async () => {
    const tenant = randomUuid();
    const orgId = await backend.seedOrganisation("entra", tenant);
    const owner = await backend.seedPerson({
      organisationId: orgId,
      subject: randomUuid(),
      displayName: "Owner Person",
      role: "admin",
    });
    const agent = await backend.seedAgent(orgId, owner, "bryony");
    const hub = await backend.seedOrganisation("pairing", `hub-${randomUuid()}`);
    const bea = await backend.seedPerson({
      organisationId: hub,
      subject: "bea-sub",
      displayName: "Bea Bridge",
    });
    const bound = randomUuid();
    await backend.seedLink({
      organisationId: hub,
      userId: bea,
      externalOrganisation: bound,
      subject: "bea-entra",
    });
    const before = await backend.members(tenant);

    const refusals: [PrincipalIdentity, string][] = [
      [account(tenant, agent.subject), "This subject is registered as an agent."],
      [
        account(bound, "bea-entra"),
        "This account is linked to a member, as whom it signs in. Unlink it from that member first.",
      ],
      [
        account(bound, randomUuid()),
        "Accounts of this provider organisation are linked into another organisation. Invite this person there instead, where they link their account from a paired device.",
      ],
      [
        account(tenant, `subspace-agent:${randomUuid()}`),
        "This form of subject is kept for members who sign in only with a key.",
      ],
    ];
    for (const [identity, message] of refusals) {
      const error = await failure(
        backend.run((store) => provision(store, identity, profile("Refused Person"), "member")),
      );
      expect(messages(error)).toContain(message);
    }
    expect(await backend.members(tenant)).toEqual(before);
    expect(await backend.organisationCount(bound)).toBe(0);
    expect(await backend.audits(tenant, "pairingInviteRevoked")).toEqual([]);
  });

  test("deactivating a member whose invite revocation cannot be audited changes neither their state nor the invites", async () => {
    const tenant = randomUuid();
    const orgId = await backend.seedOrganisation("entra", tenant);
    const adminIdentity = account(tenant, randomUuid());
    const admin = await backend.run((store) =>
      provision(store, adminIdentity, profile("Ada Admin"), "admin"),
    );
    const person = await backend.seedPerson({
      organisationId: orgId,
      subject: randomUuid(),
      displayName: "Pell Person",
    });
    const forPerson = await backend.seedInvite({
      organisationId: orgId,
      issuerId: admin.id,
      userId: person,
    });
    await backend.failAudit("pairingInviteRevoked");
    try {
      const error = await failure(
        backend.run((store) =>
          provision(store, adminIdentity, profile("Ada Admin"), "admin", false),
        ),
      );
      expect(messages(error)).toContain("forced audit failure");
      expect((await backend.members(tenant)).find((row) => row.id === admin.id)?.active).toBe(true);
      expect((await backend.invites(admin.id)).find((row) => row.id === forPerson)?.revoked).toBe(
        false,
      );
      expect(await backend.audits(tenant, "pairingInviteRevoked")).toEqual([]);
    } finally {
      await backend.restoreAudit();
    }
  });
}

async function sqliteBackend(): Promise<Backend> {
  const file = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const connect = () =>
    Effect.runPromise(openSqlite(file.path).pipe(Effect.provideService(Scope.Scope, scope)));
  const db = await connect();
  const exec = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);
  const connections = [db];
  const trigger = "forced_audit_failure";
  const raw = (sql: string) => {
    const connection = new SqliteFile(file.path);
    try {
      connection.run(sql);
    } finally {
      connection.close();
    }
  };
  return {
    run: (use) =>
      Effect.runPromise(use(memberRegistrationSqlite(sqliteIssueActivity(db, () => Effect.void)))),
    runners: async (count) => {
      while (connections.length < count) connections.push(await connect());
      return connections.slice(0, count).map(
        (connection): Run =>
          (use) =>
            Effect.runPromise(
              use(memberRegistrationSqlite(sqliteIssueActivity(connection, () => Effect.void))),
            ),
      );
    },
    seedOrganisation: async (provider, externalId) => {
      const id = randomUuid();
      await exec(
        Effect.gen(function* () {
          yield* db.insert(sqlite.organisations).values({ id, provider, externalId });
        }),
      );
      return id;
    },
    seedPerson: async (person) => {
      const id = randomUuid();
      await exec(
        Effect.gen(function* () {
          yield* db.insert(sqlite.users).values({
            id,
            organisationId: person.organisationId,
            subject: person.subject,
            displayName: person.displayName,
            role: person.role ?? "member",
            tokenRole: person.tokenRole ?? null,
            active: person.active ?? true,
            username: person.username ?? null,
          });
        }),
      );
      return id;
    },
    seedAgent: async (organisationId, registeredById, nick) => {
      const id = randomUuid();
      const subject = randomUuid();
      await exec(
        Effect.gen(function* () {
          yield* db.insert(sqlite.users).values({
            id,
            organisationId,
            subject,
            ...agentNameValues({ name: `${nick}-agent` }),
            agentRank: "crew",
            agentFleet: "alpha",
            agentModel: "example-model",
            registeredById,
            agentIrcNick: nick,
            username: nick,
          });
        }),
      );
      return { id, subject };
    },
    seedLink: async (link) => {
      await exec(
        Effect.gen(function* () {
          yield* db.insert(sqlite.memberIdentities).values({
            organisationId: link.organisationId,
            userId: link.userId,
            provider: "entra",
            externalOrganisation: link.externalOrganisation,
            subject: link.subject,
          });
        }),
      );
    },
    seedInvite: async (invite) => {
      const id = randomUuid();
      await exec(
        Effect.gen(function* () {
          yield* db.insert(sqlite.pairingInvites).values({
            id,
            organisationId: invite.organisationId,
            userId: invite.userId,
            createdById: invite.issuerId,
            tokenHash: digest(),
            expiresAt: invite.expiresAt ?? future(),
            redeemedAt: invite.redeemedAt ?? null,
            revokedAt: invite.revokedAt ?? null,
          });
        }),
      );
      return id;
    },
    organisationCount: async (externalId) =>
      (
        await exec(
          db
            .select({ id: sqlite.organisations.id })
            .from(sqlite.organisations)
            .where(eq(sqlite.organisations.externalId, externalId)),
        )
      ).length,
    members: (externalId) =>
      exec(
        db
          .select({
            id: sqlite.users.id,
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
          .innerJoin(sqlite.organisations, eq(sqlite.users.organisationId, sqlite.organisations.id))
          .where(eq(sqlite.organisations.externalId, externalId)),
      ),
    invites: (issuerId) =>
      Effect.runPromise(
        db
          .select({
            id: sqlite.pairingInvites.id,
            userId: sqlite.pairingInvites.userId,
            revokedAt: sqlite.pairingInvites.revokedAt,
          })
          .from(sqlite.pairingInvites)
          .where(eq(sqlite.pairingInvites.createdById, issuerId))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                id: row.id,
                userId: row.userId,
                revoked: row.revokedAt !== null,
              })),
            ),
          ),
      ),
    audits: (externalId, action) =>
      exec(
        db
          .select({
            action: sqlite.auditLogs.action,
            entityId: sqlite.auditLogs.entityId,
            actorType: sqlite.auditLogs.actorType,
            actorId: sqlite.auditLogs.actorId,
            actorDisplayName: sqlite.auditLogs.actorDisplayName,
            source: sqlite.auditLogs.source,
            changes: sqlite.auditLogs.changes,
          })
          .from(sqlite.auditLogs)
          .innerJoin(
            sqlite.organisations,
            eq(sqlite.auditLogs.organisationId, sqlite.organisations.id),
          )
          .where(
            and(
              eq(sqlite.organisations.externalId, externalId),
              eq(sqlite.auditLogs.action, action),
            ),
          ),
      ),
    failAudit: async (action) =>
      raw(
        `CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs WHEN NEW.action = '${action}' BEGIN SELECT RAISE(ABORT, 'forced audit failure'); END`,
      ),
    restoreAudit: async () => raw(`DROP TRIGGER ${trigger}`),
    close: async () => {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await file.drop();
    },
  };
}

async function postgresBackend(): Promise<Backend> {
  const database = await isolatedDatabase("member_registration_store");
  const layer = databaseLayer(database.url, 4);
  const withDb = <A, E>(use: (db: (typeof Database)["Service"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(Effect.flatMap(Database, use).pipe(Effect.provide(layer)));
  const run: Run = (use) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) => use(memberRegistrationPostgres(db))).pipe(
        Effect.provide(layer),
      ),
    );
  const trigger = "forced_audit_failure";
  return {
    run,
    runners: async (count) => Array.from({ length: count }, () => run),
    seedOrganisation: async (provider, externalId) => {
      const id = randomUuid();
      await withDb((db) => db.insert(postgres.organisations).values({ id, provider, externalId }));
      return id;
    },
    seedPerson: async (person) => {
      const id = randomUuid();
      await withDb((db) =>
        db.insert(postgres.users).values({
          id,
          organisationId: person.organisationId,
          subject: person.subject,
          displayName: person.displayName,
          role: person.role ?? "member",
          tokenRole: person.tokenRole ?? null,
          active: person.active ?? true,
          username: person.username ?? null,
        }),
      );
      return id;
    },
    seedAgent: async (organisationId, registeredById, nick) => {
      const id = randomUuid();
      const subject = randomUuid();
      await withDb((db) =>
        db.insert(postgres.users).values({
          id,
          organisationId,
          subject,
          ...agentNameValues({ name: `${nick}-agent` }),
          agentRank: "crew",
          agentFleet: "alpha",
          agentModel: "example-model",
          registeredById,
          agentIrcNick: nick,
          username: nick,
        }),
      );
      return { id, subject };
    },
    seedLink: async (link) => {
      await withDb((db) =>
        db.insert(postgres.memberIdentities).values({
          organisationId: link.organisationId,
          userId: link.userId,
          provider: "entra",
          externalOrganisation: link.externalOrganisation,
          subject: link.subject,
        }),
      );
    },
    seedInvite: async (invite) => {
      const id = randomUuid();
      await withDb((db) =>
        db.insert(postgres.pairingInvites).values({
          id,
          organisationId: invite.organisationId,
          userId: invite.userId,
          createdById: invite.issuerId,
          tokenHash: digest(),
          expiresAt: invite.expiresAt ?? future(),
          redeemedAt: invite.redeemedAt ?? null,
          revokedAt: invite.revokedAt ?? null,
        }),
      );
      return id;
    },
    organisationCount: async (externalId) =>
      (
        await withDb((db) =>
          db
            .select({ id: postgres.organisations.id })
            .from(postgres.organisations)
            .where(eq(postgres.organisations.externalId, externalId)),
        )
      ).length,
    members: (externalId) =>
      withDb((db) =>
        db
          .select({
            id: postgres.users.id,
            subject: postgres.users.subject,
            displayName: postgres.users.displayName,
            email: postgres.users.email,
            role: postgres.users.role,
            tokenRole: postgres.users.tokenRole,
            active: postgres.users.active,
            username: postgres.users.username,
            agentRank: postgres.users.agentRank,
          })
          .from(postgres.users)
          .innerJoin(
            postgres.organisations,
            eq(postgres.users.organisationId, postgres.organisations.id),
          )
          .where(eq(postgres.organisations.externalId, externalId)),
      ),
    invites: (issuerId) =>
      withDb((db) =>
        db
          .select({
            id: postgres.pairingInvites.id,
            userId: postgres.pairingInvites.userId,
            revokedAt: postgres.pairingInvites.revokedAt,
          })
          .from(postgres.pairingInvites)
          .where(eq(postgres.pairingInvites.createdById, issuerId))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                id: row.id,
                userId: row.userId,
                revoked: row.revokedAt !== null,
              })),
            ),
          ),
      ),
    audits: (externalId, action) =>
      withDb((db) =>
        db
          .select({
            action: postgres.auditLogs.action,
            entityId: postgres.auditLogs.entityId,
            actorType: postgres.auditLogs.actorType,
            actorId: postgres.auditLogs.actorId,
            actorDisplayName: postgres.auditLogs.actorDisplayName,
            source: postgres.auditLogs.source,
            changes: postgres.auditLogs.changes,
          })
          .from(postgres.auditLogs)
          .innerJoin(
            postgres.organisations,
            eq(postgres.auditLogs.organisationId, postgres.organisations.id),
          )
          .where(
            and(
              eq(postgres.organisations.externalId, externalId),
              eq(postgres.auditLogs.action, action),
            ),
          ),
      ),
    failAudit: async (action) => {
      await database.client.query(
        `CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced audit failure'; END $$; CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW WHEN (NEW.action = '${action}') EXECUTE FUNCTION ${trigger}();`,
      );
    },
    restoreAudit: async () => {
      await database.client.query(
        `DROP TRIGGER ${trigger} ON audit_logs; DROP FUNCTION ${trigger}();`,
      );
    },
    close: () => database.drop(),
  };
}

describe("member registration on a migrated SQLite file", () => {
  storeTests(sqliteBackend);
});

describe.skipIf(!testDatabase)("member registration on a fresh PostgreSQL database", () => {
  storeTests(postgresBackend);
});

describe.skipIf(!testDatabase)(
  "the PostgreSQL entry points the API and the membership command call",
  () => {
    let database: Awaited<ReturnType<typeof isolatedDatabase>>;
    const layer = () => databaseLayer(database.url, 2);
    const run = <A, E>(effect: Effect.Effect<A, E, SelectedDatabase>) =>
      Effect.runPromise(effect.pipe(Effect.provide(layer())));

    beforeAll(async () => {
      database = await isolatedDatabase("member_registration_entries");
    });
    afterAll(async () => {
      await database?.drop();
    });

    test("the sign-in, token role and membership functions register, record and revoke as the store does", async () => {
      const tenant = randomUuid();
      const adminSubject = randomUuid();
      const admin = await run(
        signInRegistered(entra(tenant, adminSubject, { roles: [adminRole] }), adminPolicy()),
      );
      expect(admin).toMatchObject({ role: "admin", tokenRole: "admin" });
      const person = await run(
        provisionRegistered(account(tenant, randomUuid()), profile("Pell Person"), "member"),
      );
      const invite = await database.client.query(
        "INSERT INTO pairing_invites (organisation_id, user_id, created_by_id, token_hash, expires_at) VALUES ($1, $2, $3, $4, now() + interval '1 hour') RETURNING id",
        [admin!.organisationId, person!.id, admin!.id, digest()],
      );
      const inviteId = invite.rows[0].id as string;
      const demoted = await run(applyTokenRoleRegistered(admin!, "member"));
      expect(demoted).toMatchObject({ id: admin!.id, tokenRole: "member" });
      const revoked = await database.client.query(
        "SELECT revoked_at FROM pairing_invites WHERE id = $1",
        [inviteId],
      );
      expect(revoked.rows[0].revoked_at).not.toBeNull();
      await run(
        provisionRegistered(account(tenant, adminSubject), profile("Ada Admin"), "member", false),
      );
      expect(
        (await database.client.query("SELECT active FROM users WHERE id = $1", [admin!.id])).rows[0]
          .active,
      ).toBe(false);
    });
  },
);
