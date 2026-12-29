import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import { fleetAuthority, getFleetAccess, updateFleetAccess } from "../src/stores/fleet-access";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  const org = crypto.randomUUID();
  const foreignOrg = crypto.randomUUID();
  const organisations = [org, foreignOrg].map((id) => ({
    id,
    externalId: id,
    provider: "entra" as const,
  }));
  const users = [
    {
      id: crypto.randomUUID(),
      organisationId: org,
      subject: "admin",
      displayName: "Admin",
      role: "admin" as const,
      tokenRole: "admin" as const,
    },
    { id: crypto.randomUUID(), organisationId: org, subject: "operator", displayName: "Operator" },
    {
      id: crypto.randomUUID(),
      organisationId: org,
      subject: "inactive",
      displayName: "Inactive",
      active: false,
    },
    {
      id: crypto.randomUUID(),
      organisationId: foreignOrg,
      subject: "foreign",
      displayName: "Foreign",
    },
  ];
  const fleetId = crypto.randomUUID();
  const fleet = { id: fleetId, organisationId: org, name: "Example fleet", slug: "example" };
  const credential = {
    id: crypto.randomUUID(),
    organisationId: org,
    userId: users[1]!.id,
    fingerprint: "01".repeat(32),
    algorithm: "EdDSA" as const,
    certificate: "fixture",
    publicKey: "fixture",
    scopes: ["api" as const],
  };
  return { organisations, users, fleet, credential };
}

function verify({ fleet, credential }: ReturnType<typeof fixture>, users: readonly Member[]) {
  return Effect.gen(function* () {
    const [admin, operator, inactive, foreign] = users as readonly [Member, Member, Member, Member];
    const get = (member: Member) => getFleetAccess(member, fleet.id.toUpperCase());
    const set = (
      member: Member,
      subject: string,
      version: number,
      role: "observer" | "admiral" | "fleetAdmin" | null,
      pairing = false,
      providers = false,
    ) =>
      updateFleetAccess(member, fleet.id.toUpperCase(), {
        subject,
        version,
        role,
        pairing,
        providers,
      });
    const check = () => fleetAuthority(fleet.id, { device: credential.id, user: operator.id });
    const error = (effect: ReturnType<typeof set>) => effect.pipe(Effect.flip);
    expect(yield* get(admin)).toMatchObject({
      version: 0,
      role: "fleetAdmin",
      pairing: false,
      providers: false,
      officerCode: false,
      canManage: true,
      grants: [],
      people: [
        { id: admin.id, name: admin.displayName },
        { id: operator.id, name: operator.displayName },
      ],
    });
    expect(yield* get({ ...admin, roleSource: "token", tokenGrant: "member" })).toMatchObject({
      role: null,
      canManage: false,
    });
    expect(yield* get(operator)).toMatchObject({
      role: null,
      canManage: false,
      grants: [],
      people: [],
    });
    expect(yield* get(foreign).pipe(Effect.flip)).toMatchObject({ status: 404 });
    expect(yield* error(set(admin, admin.id, 0, "fleetAdmin"))).toMatchObject({ status: 403 });
    expect(yield* error(set(admin, "all", 0, "observer"))).toMatchObject({ status: 403 });
    expect(yield* error(set(admin, foreign.id, 0, "admiral"))).toMatchObject({ status: 404 });
    expect(yield* error(set(admin, inactive.id, 0, "admiral"))).toMatchObject({ status: 404 });
    expect(yield* error(set(admin, operator.id, 0, "observer", true))).toMatchObject({
      status: 400,
    });

    expect(yield* set(admin, operator.id.toUpperCase(), 0, "fleetAdmin", true)).toMatchObject({
      version: 1,
      role: "fleetAdmin",
      grants: [{ subject: operator.id, role: "fleetAdmin", pairing: true, providers: false }],
    });
    expect(yield* check()).toMatchObject({ role: "fleetAdmin", pairing: true, providers: false });
    expect(
      yield* fleetAuthority(fleet.id, { device: credential.id, user: admin.id }),
    ).toBeUndefined();
    expect(yield* error(set(operator, operator.id, 1, "fleetAdmin", true, true))).toMatchObject({
      status: 403,
    });
    expect(yield* error(set(operator, "all", 1, "admiral"))).toMatchObject({ status: 400 });
    expect(yield* set(operator, "all", 1, "observer")).toMatchObject({
      version: 2,
      role: "fleetAdmin",
    });
    expect(yield* get(admin)).toMatchObject({
      role: "fleetAdmin",
      pairing: false,
      providers: false,
      canManage: true,
    });
    expect(yield* error(set(admin, operator.id, 1, null))).toMatchObject({
      status: 409,
      currentVersion: 2,
    });
    expect(yield* set(admin, operator.id, 2, null)).toMatchObject({ version: 3 });
    expect(yield* check()).toMatchObject({ role: "observer", pairing: false, providers: false });
    expect(yield* error(set(operator, "all", 3, null))).toMatchObject({ status: 403 });
    expect(yield* set(admin, "all", 3, null)).toMatchObject({
      version: 4,
      role: "fleetAdmin",
      grants: [],
    });
    expect(yield* check()).toMatchObject({ role: null, pairing: false, providers: false });
  });
}

test("SQLite separates organisation roles, fleet grants and device capability", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* db.insert(sqlite.organisations).values(data.organisations);
      const users = yield* db.insert(sqlite.users).values(data.users).returning();
      yield* db.insert(sqlite.fleets).values(data.fleet);
      yield* db.insert(sqlite.agentCredentials).values(data.credential);
      const events: string[] = [];
      const activity = sqliteIssueActivity(db, (message) =>
        Effect.sync(() => {
          events.push(message);
        }),
      );
      yield* verify(data, users).pipe(
        Effect.provideService(SelectedDatabase, { backend: "sqlite", ...activity }),
      );
      expect(events).toHaveLength(4);
      expect((yield* db.select().from(sqlite.auditLogs)).map((row) => row.action)).toEqual(
        Array(4).fill("fleetAccessChanged"),
      );
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL fleet access", () => {
  test("separates organisation roles, fleet grants and device capability", async () => {
    const database = await isolatedDatabase("fleet_management");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisations);
          const users = yield* db.insert(postgres.users).values(data.users).returning();
          yield* db.insert(postgres.fleets).values(data.fleet);
          yield* db.insert(postgres.agentCredentials).values(data.credential);
          yield* verify(data, users);
          expect((yield* db.select().from(postgres.auditLogs)).map((row) => row.action)).toEqual(
            Array(4).fill("fleetAccessChanged"),
          );
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
