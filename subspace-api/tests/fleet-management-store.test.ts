import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import { canManageFleet, type ManagementReads } from "../src/stores/fleet-management/reads";
import { managementReadsPostgres } from "../src/stores/fleet-management/postgres";
import { managementReadsSqlite } from "../src/stores/fleet-management/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

function fixture() {
  const organisationId = crypto.randomUUID();
  const otherOrg = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const fleetId = crypto.randomUUID();
  const foreignFleetId = crypto.randomUUID();
  return {
    organisationId,
    adminId,
    deviceId,
    fleetId,
    foreignFleetId,
    organisations: [organisationId, otherOrg].map((id) => ({
      id,
      provider: "entra" as const,
      externalId: id,
    })),
    user: {
      id: adminId,
      organisationId,
      subject: "admin",
      displayName: "Administrator",
      role: "admin" as const,
    },
    credential: {
      id: deviceId,
      organisationId,
      userId: adminId,
      fingerprint: "01".repeat(32),
      algorithm: "EdDSA" as const,
      certificate: "fixture",
      publicKey: "fixture",
      scopes: ["api" as const],
    },
    fleets: [
      { id: fleetId, organisationId, name: "Owned fleet", slug: foreignFleetId },
      { id: foreignFleetId, organisationId: otherOrg, name: "Foreign fleet", slug: "foreign" },
    ],
  };
}

type UserChange = { active?: boolean; tokenRole?: "member" };

function verify(
  data: ReturnType<typeof fixture>,
  store: ManagementReads,
  update: (change: UserChange) => Effect.Effect<unknown, unknown>,
  revoke: Effect.Effect<unknown, unknown>,
) {
  return Effect.gen(function* () {
    const { organisationId, fleetId, foreignFleetId, deviceId } = data;
    expect(yield* store.fleetExists(organisationId.toUpperCase(), fleetId.toUpperCase())).toBe(
      true,
    );
    expect(yield* store.fleetExists(organisationId, foreignFleetId)).toBe(false);
    expect(yield* store.fleetExists(organisationId, crypto.randomUUID())).toBe(false);
    const check = (fleet: string, device: string, entraAdminRole: string | null = "Admins") =>
      canManageFleet(store, { entraAdminRole }, fleet, device);
    expect(yield* check(fleetId.toUpperCase(), deviceId.toUpperCase())).toBe(true);
    expect(yield* check(foreignFleetId, deviceId)).toBe(false);
    expect(yield* check(fleetId, crypto.randomUUID())).toBe(false);
    yield* update({ tokenRole: "member" });
    expect(yield* check(fleetId, deviceId)).toBe(false);
    expect(yield* check(fleetId, deviceId, null)).toBe(true);
    yield* update({ active: false });
    expect(yield* check(fleetId, deviceId, null)).toBe(false);
    yield* update({ active: true });
    yield* revoke;
    expect(yield* check(fleetId, deviceId, null)).toBe(false);
  });
}

test("SQLite rechecks fleet, member and device scope for each session", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* db.insert(sqlite.organisations).values(data.organisations);
      yield* db.insert(sqlite.users).values(data.user);
      yield* db.insert(sqlite.fleets).values(data.fleets);
      yield* db.insert(sqlite.agentCredentials).values(data.credential);
      yield* verify(
        data,
        managementReadsSqlite(db),
        (change) => db.update(sqlite.users).set(change).where(eq(sqlite.users.id, data.adminId)),
        db
          .update(sqlite.agentCredentials)
          .set({ revokedAt: new Date() })
          .where(eq(sqlite.agentCredentials.id, data.deviceId)),
      );
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL fleet management", () => {
  test("rechecks fleet, member and device scope for each session", async () => {
    const database = await isolatedDatabase("fleet_management");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          Effect.gen(function* () {
            const data = fixture();
            yield* db.insert(postgres.organisations).values(data.organisations);
            yield* db.insert(postgres.users).values(data.user);
            yield* db.insert(postgres.fleets).values(data.fleets);
            yield* db.insert(postgres.agentCredentials).values(data.credential);
            yield* verify(
              data,
              managementReadsPostgres(db),
              (change) =>
                db.update(postgres.users).set(change).where(eq(postgres.users.id, data.adminId)),
              db
                .update(postgres.agentCredentials)
                .set({ revokedAt: new Date() })
                .where(eq(postgres.agentCredentials.id, data.deviceId)),
            );
          }),
        ).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
