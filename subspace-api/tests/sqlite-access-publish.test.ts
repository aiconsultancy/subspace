import { describe, expect, test } from "bun:test";
import { Database as SqliteFile } from "bun:sqlite";
import { eq } from "drizzle-orm";
import { Effect, Exit } from "effect";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { agentCatalogueSqlite, agentReadsSqlite } from "../src/stores/agent-catalogue/sqlite";
import { agentAdministrationSqlite } from "../src/stores/agent-administration/sqlite";
import { localMemberSqlite } from "../src/stores/dev-bootstrap/sqlite";
import type { FleetWriteTransaction } from "../src/stores/fleet-writes/contract";
import { createFleetWith, updateFleetWith } from "../src/stores/fleet-writes/policy";
import { runFleetWritesSqlite } from "../src/stores/fleet-writes/sqlite";
import { memberRegistrationSqlite } from "../src/stores/member-registration/sqlite";
import { provisionMember } from "../src/stores/member-registration/policy";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { bootstrapOwnerSqlite } from "../src/stores/owner-bootstrap/sqlite";
import { withSqlite } from "./local-sqlite";

// The access-affecting SQLite writes publish `accessChanged` for an organisation once their
// transaction commits, on the columns and rows PostgreSQL's access triggers watch. A rolled-back
// write publishes nothing, and an update that leaves those columns alone publishes nothing.

const id = () => crypto.randomUUID();

const accessEvent = (organisationId: string) => ({ organisationId, accessChanged: true });

function recorder() {
  const payloads: string[] = [];
  const publish: IssueActivityPublisher = (payload) =>
    Effect.sync(() => void payloads.push(payload));
  const events = () => payloads.map((payload) => JSON.parse(payload) as unknown);
  return { publish, events };
}

function seedOrganisation(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const organisationId = id();
    yield* db
      .insert(sqlite.organisations)
      .values({ id: organisationId, provider: "dev", externalId: `access-${organisationId}` });
    return organisationId;
  });
}

function seedUser(
  db: SqliteDatabase,
  organisationId: string,
  values: Partial<typeof sqlite.users.$inferInsert> = {},
) {
  return Effect.gen(function* () {
    const userId = id();
    yield* db.insert(sqlite.users).values({
      id: userId,
      organisationId,
      subject: `${userId}@example.com`,
      displayName: "Ada Member",
      role: "member",
      username: `ada-${userId.slice(0, 8)}`,
      ...values,
    });
    return userId;
  });
}

function seedFleet(db: SqliteDatabase, organisationId: string, slug: string) {
  return Effect.gen(function* () {
    const fleetId = id();
    yield* db.insert(sqlite.fleets).values({ id: fleetId, organisationId, slug, name: slug });
    return fleetId;
  });
}

function seedAgent(
  db: SqliteDatabase,
  organisationId: string,
  registeredById: string,
  fleetId: string,
  name: string,
) {
  return Effect.gen(function* () {
    const agentId = id();
    const nick = name.toLowerCase().replace(/\s+/g, "-");
    yield* db.insert(sqlite.users).values({
      id: agentId,
      organisationId,
      subject: `agent-${agentId}`,
      ...agentNameValues({ name }),
      role: "member",
      agentRank: "crew",
      agentFleet: "alpha",
      agentFleetId: fleetId,
      agentModel: "example-model",
      registeredById,
      agentIrcNick: nick,
      username: nick,
    });
    return agentId;
  });
}

const devSignIn = (externalId: string, email: string) => ({
  email,
  displayName: "Local Developer",
  externalId,
  dev: { keyPath: "", channels: "#example", ircHost: "127.0.0.1", ircPort: 6667 },
  reserved: new Set<string>(),
  usernameFrom: { name: "Local Developer", email },
});

describe("member registration publishes token and membership role changes after commit", () => {
  test("a token role change publishes once, and only once the transaction has committed", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const organisationId = yield* seedOrganisation(db);
        const member = yield* seedUser(db, organisationId);
        const countedInside: number[] = [];
        yield* memberRegistrationSqlite(activity).transaction((edits) =>
          Effect.gen(function* () {
            yield* edits.setTokenRole(member, "admin");
            countedInside.push(events().length);
          }),
        );
        expect(countedInside).toEqual([0]);
        expect(events()).toEqual([accessEvent(organisationId)]);
      }),
    ));

  test("recording the token role a member already has publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const organisationId = yield* seedOrganisation(db);
        const member = yield* seedUser(db, organisationId, { tokenRole: "admin" });
        yield* memberRegistrationSqlite(activity).transaction((edits) =>
          edits.setTokenRole(member, "admin"),
        );
        expect(events()).toEqual([]);
      }),
    ));

  test("a role change publishes, and an edit that leaves the access columns alone does not", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const organisationId = yield* seedOrganisation(db);
        const member = yield* seedUser(db, organisationId);
        const store = memberRegistrationSqlite(activity);
        const identity = {
          provider: "dev" as const,
          externalOrganisation: `access-${organisationId}`,
          subject: `${member}@example.com`,
        };
        const profile = { displayName: "Renamed", email: "renamed@example.com" };
        const renamed = yield* provisionMember(store, identity, profile, "member");
        expect(renamed).toMatchObject({ id: member, ...profile, active: true, role: "member" });
        expect(events()).toEqual([]);
        yield* provisionMember(store, identity, profile, "admin");
        expect(events()).toEqual([accessEvent(organisationId)]);
        yield* provisionMember(store, identity, profile, "admin");
        expect(events()).toEqual([accessEvent(organisationId)]);
      }),
    ));

  test("a rolled-back membership change restores the row and publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const organisationId = yield* seedOrganisation(db);
        const member = yield* seedUser(db, organisationId);
        const exit = yield* Effect.exit(
          memberRegistrationSqlite(sqliteIssueActivity(db, publish)).transaction((edits) =>
            Effect.gen(function* () {
              const before = yield* edits.memberBySubject(organisationId, `${member}@example.com`);
              const changed = yield* edits.updateMember(before!, {
                active: false,
                username: before!.username!,
              });
              expect(changed.active).toBe(false);
              expect(events()).toEqual([]);
              return yield* Effect.fail("rolled back");
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(events()).toEqual([]);
        const [stored] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, member));
        expect(stored?.active).toBe(true);
      }),
    ));

  test("a rolled-back token role change publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const organisationId = yield* seedOrganisation(db);
        const member = yield* seedUser(db, organisationId);
        const exit = yield* Effect.exit(
          memberRegistrationSqlite(activity).transaction((edits) =>
            Effect.gen(function* () {
              yield* edits.setTokenRole(member, "admin");
              return yield* Effect.fail("rolled back");
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(events()).toEqual([]);
      }),
    ));
});

describe("agent catalogue and administration publish agent access changes after commit", () => {
  test("deactivating an agent publishes once, and a rename publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const organisationId = yield* seedOrganisation(db);
        const owner = yield* seedUser(db, organisationId, { role: "admin" });
        const fleet = yield* seedFleet(db, organisationId, "alpha");
        yield* seedAgent(db, organisationId, owner, fleet, "Bryony");
        const store = agentCatalogueSqlite(activity);
        yield* store.transaction((edits) =>
          Effect.gen(function* () {
            const held = yield* edits.agentNamed(organisationId, "Bryony");
            return yield* edits.updateAgent(held!.agent, { displayName: "Bryony Two" });
          }),
        );
        expect(events()).toEqual([]);
        yield* store.transaction((edits) =>
          Effect.gen(function* () {
            const held = yield* edits.agentNamed(organisationId, "Bryony Two");
            return yield* edits.updateAgent(held!.agent, { active: false });
          }),
        );
        expect(events()).toEqual([accessEvent(organisationId)]);
      }),
    ));

  test("moving an agent to another fleet publishes, a rolled-back move does not", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const organisationId = yield* seedOrganisation(db);
        const owner = yield* seedUser(db, organisationId, { role: "admin" });
        const alpha = yield* seedFleet(db, organisationId, "alpha");
        const beta = yield* seedFleet(db, organisationId, "beta");
        yield* seedAgent(db, organisationId, owner, alpha, "Bryony");
        const store = agentCatalogueSqlite(activity);
        const exit = yield* Effect.exit(
          store.transaction((edits) =>
            Effect.gen(function* () {
              const held = yield* edits.agentNamed(organisationId, "Bryony");
              yield* edits.updateAgent(held!.agent, { agentFleetId: beta, agentFleet: "beta" });
              return yield* Effect.fail("rolled back");
            }),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(events()).toEqual([]);
        yield* store.transaction((edits) =>
          Effect.gen(function* () {
            const held = yield* edits.agentNamed(organisationId, "Bryony");
            return yield* edits.updateAgent(held!.agent, {
              agentFleetId: beta,
              agentFleet: "beta",
            });
          }),
        );
        expect(events()).toEqual([accessEvent(organisationId)]);
      }),
    ));

  test("the administration path publishes an agent's deactivation", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const organisationId = yield* seedOrganisation(db);
        const owner = yield* seedUser(db, organisationId, { role: "admin" });
        const fleet = yield* seedFleet(db, organisationId, "alpha");
        const agent = yield* seedAgent(db, organisationId, owner, fleet, "Bryony");
        yield* agentAdministrationSqlite(activity).transaction(organisationId, (edits) =>
          Effect.gen(function* () {
            const old = yield* edits.agentById(organisationId, agent);
            return yield* edits.updateAgent(old!, { active: false });
          }),
        );
        expect(events()).toEqual([accessEvent(organisationId)]);
        expect((yield* agentReadsSqlite(db, organisationId).agent(agent))?.agent.active).toBe(
          false,
        );
      }),
    ));
});

describe("fleet writes publish changes to people's fleet lists after commit", () => {
  const fleet = {
    slug: "alpha",
    name: "Alpha",
    ircHost: "irc.example.com",
    ircPort: 6697,
    ircTls: true,
  };
  const administrator = (db: SqliteDatabase) =>
    Effect.gen(function* () {
      const organisationId = yield* seedOrganisation(db);
      const userId = yield* seedUser(db, organisationId, { role: "admin" });
      const [member] = yield* db.select().from(sqlite.users).where(eq(sqlite.users.id, userId));
      return member!;
    });

  test("a new or renamed fleet publishes once, and any other edit publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const { publishAccessChanged } = sqliteIssueActivity(db, publish);
        const transact = runFleetWritesSqlite(db, publishAccessChanged);
        const admin = yield* administrator(db);
        yield* createFleetWith(transact, admin, fleet);
        expect(events()).toEqual([accessEvent(admin.organisationId)]);
        yield* updateFleetWith(transact, admin, "alpha", { name: "Bravo" });
        expect(events()).toHaveLength(2);
        yield* updateFleetWith(transact, admin, "alpha", { slug: "bravo", ircPort: 6698 });
        yield* updateFleetWith(transact, admin, "bravo", { name: "Bravo" });
        expect(events()).toHaveLength(2);
      }),
    ));

  test("a creation or rename that rolls back publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const { publishAccessChanged } = sqliteIssueActivity(db, publish);
        const transact = runFleetWritesSqlite(db, publishAccessChanged);
        const failAfter: FleetWriteTransaction = (work) =>
          transact((store) => Effect.andThen(work(store), Effect.die("refused")));
        const admin = yield* administrator(db);
        yield* seedFleet(db, admin.organisationId, "bravo");
        for (const write of [
          createFleetWith(failAfter, admin, fleet),
          updateFleetWith(failAfter, admin, "bravo", { name: "Bravo" }),
        ])
          expect(Exit.isFailure(yield* Effect.exit(write))).toBe(true);
        expect(events()).toEqual([]);
      }),
    ));
});

describe("owner bootstrap publishes an owner's reactivation after commit", () => {
  test("reactivating a deactivated owner publishes once, and creating one publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const externalOrganisation = `hub-${id()}`;
        const request = {
          externalOrganisation,
          displayName: "Ada Owner",
          lifetime: 3600,
          reserved: new Set<string>(),
        };
        const created = yield* bootstrapOwnerSqlite(activity, request);
        expect(created.ownerReactivated).toBe(false);
        expect(events()).toEqual([]);
        yield* db
          .update(sqlite.users)
          .set({ active: false })
          .where(eq(sqlite.users.id, created.owner.id));
        const reactivated = yield* bootstrapOwnerSqlite(activity, {
          ...request,
          reactivate: true,
        });
        expect(reactivated.ownerReactivated).toBe(true);
        expect(events()).toEqual([accessEvent(reactivated.organisationId)]);
      }),
    ));

  test("a reactivation whose later audit write fails publishes nothing and rolls back", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const request = {
          externalOrganisation: `hub-${id()}`,
          displayName: "Ada Owner",
          lifetime: 3600,
          reserved: new Set<string>(),
        };
        const created = yield* bootstrapOwnerSqlite(activity, request);
        yield* db
          .update(sqlite.users)
          .set({ active: false })
          .where(eq(sqlite.users.id, created.owner.id));
        const raw = new SqliteFile(path);
        raw.run(
          "CREATE TRIGGER refuse_reactivation_audit BEFORE INSERT ON audit_logs WHEN NEW.action = 'memberReactivated' BEGIN SELECT RAISE(ABORT, 'audit refused'); END",
        );
        raw.close();
        const exit = yield* Effect.exit(
          bootstrapOwnerSqlite(activity, { ...request, reactivate: true }),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(events()).toEqual([]);
        const [owner] = yield* db
          .select({ active: sqlite.users.active })
          .from(sqlite.users)
          .where(eq(sqlite.users.id, created.owner.id));
        expect(owner?.active).toBe(false);
      }),
    ));

  test("a refused reactivation publishes nothing and leaves the owner deactivated", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const externalOrganisation = `hub-${id()}`;
        const request = {
          externalOrganisation,
          displayName: "Ada Owner",
          lifetime: 3600,
          reserved: new Set<string>(),
        };
        const created = yield* bootstrapOwnerSqlite(activity, request);
        yield* db
          .update(sqlite.users)
          .set({ active: false })
          .where(eq(sqlite.users.id, created.owner.id));
        const exit = yield* Effect.exit(bootstrapOwnerSqlite(activity, request));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(events()).toEqual([]);
        const [owner] = yield* db
          .select({ active: sqlite.users.active })
          .from(sqlite.users)
          .where(eq(sqlite.users.id, created.owner.id));
        expect(owner?.active).toBe(false);
      }),
    ));
});

describe("development sign-in publishes its first organisation's access after commit", () => {
  test("a first sign-in publishes its initiative and membership, a repeat publishes nothing", () =>
    withSqlite((db) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const externalId = `dev-${id()}`;
        const sign = devSignIn(externalId, "dev@example.com");
        yield* localMemberSqlite(activity, sign);
        const [org] = yield* db
          .select({ id: sqlite.organisations.id })
          .from(sqlite.organisations)
          .where(eq(sqlite.organisations.externalId, externalId));
        expect(events()).toEqual([accessEvent(org!.id), accessEvent(org!.id)]);
        yield* localMemberSqlite(activity, sign);
        expect(events()).toHaveLength(2);
      }),
    ));

  test("a sign-in whose membership is refused publishes nothing", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const { publish, events } = recorder();
        const activity = sqliteIssueActivity(db, publish);
        const raw = new SqliteFile(path);
        raw.run(
          "CREATE TRIGGER refuse_access_membership BEFORE INSERT ON initiative_memberships BEGIN SELECT RAISE(ABORT, 'membership refused'); END",
        );
        raw.close();
        const exit = yield* Effect.exit(
          localMemberSqlite(activity, devSignIn(`dev-${id()}`, "dev@example.com")),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(events()).toEqual([]);
      }),
    ));
});
