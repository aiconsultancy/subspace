import { afterAll, beforeAll, describe, test } from "bun:test";
import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import * as sqlite from "../src/db/sqlite-schema";
import { shipNameValues } from "../src/db/sqlite-ship-name";
import { keyOnlySubject } from "../src/identity";
import {
  bootstrapFleetAccess,
  getFleetAccess,
  replaceFleetServices,
  updateFleetAccess,
} from "../src/stores/fleet-access";
import { createProject } from "../src/projects";
import { provisionFleet } from "../src/provisioning";
import * as postgres from "../src/schema";
import type { FleetProvisionInput } from "../src/stores/fleet-provisioning/contract";
import { provisionFleetSqlite } from "../src/stores/fleet-provisioning/sqlite";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

/**
 * The harness for fleet provisioning's store tests: on a migrated SQLite file and a migrated PostgreSQL database, through the
 * same scenarios. Each case provisions in its own organisation, with fictional people and names,
 * and each refusal must leave every table as it was.
 */

const reserved = new Set<string>();

type Provisioned = Effect.Success<ReturnType<typeof provisionFleet>>;

export type Snapshot = {
  readonly organisations: number;
  readonly users: number;
  readonly ownerUsername: string | null;
  readonly fleets: readonly { id: string; slug: string; ircHost: string | null; version: number }[];
  readonly ships: readonly { id: string; name: string; channel: string | null; version: number }[];
  readonly agents: readonly {
    id: string;
    displayName: string;
    agentModel: string | null;
    agentShip: string | null;
    agentShipId: string | null;
    agentFleetId: string | null;
    active: boolean;
    deactivatedAt: number | null;
    deactivatedById: string | null;
    version: number;
  }[];
  readonly initiatives: readonly { id: string; name: string; fleetId: string | null }[];
  readonly grants: number;
  readonly audits: readonly string[];
  readonly auditRows: readonly (typeof postgres.auditLogs.$inferSelect)[];
};

type Adapter = {
  readonly organisation: () => string;
  readonly provision: (spec: FleetProvisionInput) => Effect.Effect<Provisioned, unknown>;
  readonly setDesktopUrl: (id: string) => Effect.Effect<void, unknown>;
  readonly deactivateOwner: (externalId: string) => Effect.Effect<void, unknown>;
  /** An active crew agent of the result's fleet; with service, a service identity's row as well. */
  readonly addCrew: (
    result: Provisioned,
    name: string,
    service: boolean,
  ) => Effect.Effect<void, unknown>;
  /** A ship of the result's fleet that no officer is on, as an earlier rename may have left. */
  readonly addShip: (
    result: Provisioned,
    name: string,
    channel: string,
  ) => Effect.Effect<void, unknown>;
  /** A captain of the result's fleet on a new ship of its own, as an administrator registers one. */
  readonly addCaptain: (
    result: Provisioned,
    name: string,
    ship: string,
  ) => Effect.Effect<void, unknown>;
  /** Put an agent on another ship, as an administrator may, so two captains share it. */
  readonly moveAgent: (
    agentId: string,
    shipId: string,
    ship: string,
  ) => Effect.Effect<void, unknown>;
  readonly snapshot: (externalId: string) => Effect.Effect<Snapshot, unknown>;
  readonly access: (
    result: Provisioned,
    change?: Pick<Parameters<typeof updateFleetAccess>[2], "role" | "officerCode">,
  ) => Effect.Effect<Effect.Success<ReturnType<typeof getFleetAccess>>, unknown>;
  readonly services: (result: Provisioned) => Effect.Effect<unknown, unknown>;
  readonly bootstrap: (result: Provisioned) => Effect.Effect<unknown, unknown>;
};

const byId = <T extends { readonly id: string }>(rows: readonly T[]) =>
  rows.toSorted((a, b) => a.id.localeCompare(b.id));
const emptySnapshot: Snapshot = {
  organisations: 0,
  users: 0,
  ownerUsername: null,
  fleets: [],
  ships: [],
  agents: [],
  initiatives: [],
  grants: 0,
  audits: [],
  auditRows: [],
};

export function specFor(organisation: string, slug = "example"): FleetProvisionInput {
  return {
    organisation,
    owner: { name: "Aubrey Example", email: "aubrey@example.com" },
    fleet: {
      slug,
      name: `Fleet ${slug}`,
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
      starbaseChannel: `#${slug}-starbase`,
      commandChannel: `#${slug}-command`,
    },
    rearAdmiral: { name: `${slug}-atlas`, ircNick: `${slug}-atlas`, model: "example-model" },
    captains: [
      {
        name: `${slug}-vireo`,
        ircNick: `${slug}-vireo`,
        model: "example-model",
        ship: "Vireo",
        channel: `#${slug}-vireo`,
      },
    ],
  };
}

const captain = (slug: string, name: string, ship: string) => ({
  name: `${slug}-${name}`,
  ircNick: `${slug}-${name}`,
  model: "example-model",
  ship,
  channel: `#${slug}-${name}`,
});

/** specFor with the captains given as [name, ship]. */
export const withCaptains = (spec: FleetProvisionInput, captains: readonly [string, string][]) => ({
  ...spec,
  captains: captains.map(([name, ship]) => captain(spec.fleet.slug, name, ship)),
});

export const agentNamed = (state: Snapshot, name: string) =>
  state.agents.find((agent) => agent.displayName === name)!;
export const shipNamed = (state: Snapshot, name: string) =>
  state.ships.find((ship) => ship.name === name)!;

const crewRow = (result: Provisioned, name: string, rank: "crew" | "captain" = "crew") => {
  const id = crypto.randomUUID();
  return {
    id,
    organisationId: result.organisationId,
    subject: keyOnlySubject(id),
    displayName: name,
    agentRank: rank,
    agentFleet: "example",
    agentFleetId: result.fleetId,
    agentModel: "example-model",
    registeredById: result.ownerId,
  };
};

const uniqueOrganisation = () => `org-${crypto.randomUUID().slice(0, 8)}`;

const initialGrants = (result: Provisioned) => ({
  grants: [{ subject: result.ownerId, role: "fleetAdmin" as const }],
});

type Row<K extends keyof Snapshot> = Snapshot[K] extends readonly (infer T)[] ? T : never;

/** The snapshot of one organisation's rows, as either database returns them. */
function toSnapshot(rows: {
  readonly users: readonly (Omit<Row<"agents">, "active" | "deactivatedAt"> & {
    readonly agentRank: string | null;
    readonly username: string | null;
    readonly active: boolean | number;
    readonly deactivatedAt: Date | number | null;
  })[];
  readonly fleets: readonly Row<"fleets">[];
  readonly ships: readonly Row<"ships">[];
  readonly initiatives: readonly Row<"initiatives">[];
  readonly grants: number;
  readonly audits: Snapshot["auditRows"];
}): Snapshot {
  const { users, fleets, ships, initiatives, grants, audits } = rows;
  return {
    organisations: 1,
    users: users.length,
    ownerUsername: users.find((u) => u.agentRank === null)?.username ?? null,
    fleets: byId(
      fleets.map((f) => ({ id: f.id, slug: f.slug, ircHost: f.ircHost, version: f.version })),
    ),
    ships: byId(
      ships.map((s) => ({ id: s.id, name: s.name, channel: s.channel, version: s.version })),
    ),
    agents: byId(
      users
        .filter((u) => u.agentRank !== null)
        .map((u) => ({
          id: u.id,
          displayName: u.displayName,
          agentModel: u.agentModel,
          agentShip: u.agentShip,
          agentShipId: u.agentShipId,
          agentFleetId: u.agentFleetId,
          active: Boolean(u.active),
          deactivatedAt: u.deactivatedAt ? new Date(u.deactivatedAt).getTime() : null,
          deactivatedById: u.deactivatedById,
          version: u.version,
        })),
    ),
    initiatives: byId(initiatives.map((i) => ({ id: i.id, name: i.name, fleetId: i.fleetId }))),
    grants,
    audits: audits.map((row) => row.action).toSorted(),
    auditRows: byId(audits),
  };
}

function sqliteAdapter(db: SqliteDatabase): Adapter {
  const snapshot = (externalId: string) =>
    Effect.gen(function* () {
      const [organisation] = yield* db
        .select({ id: sqlite.organisations.id })
        .from(sqlite.organisations)
        .where(
          and(
            eq(sqlite.organisations.provider, "pairing"),
            eq(sqlite.organisations.externalId, externalId),
          ),
        );
      if (!organisation) return emptySnapshot;
      const org = organisation.id;
      const audits = yield* db
        .select()
        .from(sqlite.auditLogs)
        .where(eq(sqlite.auditLogs.organisationId, org));
      const users = yield* db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.organisationId, org));
      const fleets = yield* db
        .select()
        .from(sqlite.fleets)
        .where(eq(sqlite.fleets.organisationId, org));
      const ships = yield* db
        .select()
        .from(sqlite.ships)
        .where(eq(sqlite.ships.organisationId, org));
      const initiatives = yield* db
        .select()
        .from(sqlite.initiatives)
        .where(eq(sqlite.initiatives.organisationId, org));
      const grants = yield* db
        .select({ id: sqlite.enrolmentTokens.id })
        .from(sqlite.enrolmentTokens)
        .where(eq(sqlite.enrolmentTokens.organisationId, org));
      return toSnapshot({ users, fleets, ships, initiatives, grants: grants.length, audits });
    });
  const activity = sqliteIssueActivity(db, () => Effect.void);
  const provide = <A, E>(work: Effect.Effect<A, E, SelectedDatabase>) =>
    work.pipe(Effect.provideService(SelectedDatabase, { backend: "sqlite", ...activity }));
  return {
    organisation: uniqueOrganisation,
    provision: (spec) => provisionFleetSqlite(activity, spec, reserved),
    access: (result, change) =>
      provide(
        Effect.gen(function* () {
          const [owner] = yield* db
            .select()
            .from(sqlite.users)
            .where(eq(sqlite.users.id, result.ownerId));
          const access = yield* getFleetAccess(owner!, result.fleetId);
          return change
            ? yield* updateFleetAccess(owner!, result.fleetId, {
                subject: result.ownerId,
                version: access.version,
                ...change,
                pairing: false,
                providers: false,
              })
            : access;
        }),
      ),
    services: (result) => provide(replaceFleetServices(result.fleetId, {})),
    bootstrap: (result) => provide(bootstrapFleetAccess(result.fleetId, initialGrants(result))),

    setDesktopUrl: (id) =>
      Effect.gen(function* () {
        yield* db
          .update(sqlite.fleets)
          .set({ fleetApiUrl: "https://desktop.example.com" })
          .where(eq(sqlite.fleets.id, id));
      }),
    deactivateOwner: (externalId) =>
      Effect.gen(function* () {
        const [organisation] = yield* db
          .select({ id: sqlite.organisations.id })
          .from(sqlite.organisations)
          .where(eq(sqlite.organisations.externalId, externalId));
        yield* db
          .update(sqlite.users)
          .set({ active: false })
          .where(
            and(
              eq(sqlite.users.organisationId, organisation!.id),
              isNull(sqlite.users.agentRank),
              eq(sqlite.users.role, "admin"),
            ),
          );
      }),
    addCrew: (result, name, service) =>
      Effect.gen(function* () {
        const row = crewRow(result, name);
        yield* db.insert(sqlite.users).values({ ...row, ...agentNameValues({ name }) });
        if (!service) return;
        const [owner] = yield* db
          .select()
          .from(sqlite.users)
          .where(eq(sqlite.users.id, result.ownerId));
        const project = yield* provide(createProject(owner!, { key: "SVC", name: "Service" }));
        yield* db.insert(sqlite.serviceAgents).values({
          organisationId: result.organisationId,
          userId: row.id,
          projectId: project.id,
          assigneeId: result.ownerId,
          createdById: result.ownerId,
        });
      }),
    addShip: (result, name, channel) =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.ships).values({
          ...shipNameValues({ name }),
          organisationId: result.organisationId,
          fleetId: result.fleetId,
          channel,
        });
      }),
    addCaptain: (result, name, ship) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .insert(sqlite.ships)
          .values({
            ...shipNameValues({ name: ship }),
            organisationId: result.organisationId,
            fleetId: result.fleetId,
            channel: null,
          })
          .returning({ id: sqlite.ships.id });
        yield* db.insert(sqlite.users).values({
          ...crewRow(result, name, "captain"),
          ...agentNameValues({ name }),
          agentShip: ship,
          agentShipId: row!.id,
        });
      }),
    moveAgent: (agentId, shipId, ship) =>
      Effect.gen(function* () {
        yield* db
          .update(sqlite.users)
          .set({ agentShipId: shipId, agentShip: ship })
          .where(eq(sqlite.users.id, agentId));
      }),
    snapshot,
  };
}

function postgresAdapter(url: string): Adapter {
  const withDb = <A>(use: (db: (typeof Database)["Service"]) => Effect.Effect<A, unknown>) =>
    Effect.flatMap(Database, use).pipe(Effect.provide(databaseLayer(url)));
  const snapshot = (externalId: string) =>
    withDb((db) =>
      Effect.gen(function* () {
        const [organisation] = yield* db
          .select({ id: postgres.organisations.id })
          .from(postgres.organisations)
          .where(
            and(
              eq(postgres.organisations.provider, "pairing"),
              eq(postgres.organisations.externalId, externalId),
            ),
          );
        if (!organisation) return emptySnapshot;
        const org = organisation.id;
        const audits = yield* db
          .select()
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, org));
        const users = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.organisationId, org));
        const fleets = yield* db
          .select()
          .from(postgres.fleets)
          .where(eq(postgres.fleets.organisationId, org));
        const ships = yield* db
          .select()
          .from(postgres.ships)
          .where(eq(postgres.ships.organisationId, org));
        const initiatives = yield* db
          .select()
          .from(postgres.initiatives)
          .where(eq(postgres.initiatives.organisationId, org));
        const grants = yield* db
          .select({ id: postgres.enrolmentTokens.id })
          .from(postgres.enrolmentTokens)
          .where(eq(postgres.enrolmentTokens.organisationId, org));
        return toSnapshot({ users, fleets, ships, initiatives, grants: grants.length, audits });
      }),
    );
  return {
    organisation: uniqueOrganisation,
    provision: (spec) => provisionFleet(spec, reserved).pipe(Effect.provide(databaseLayer(url))),
    access: (result, change) =>
      Effect.gen(function* () {
        const db = yield* Database;
        const [owner] = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, result.ownerId));
        const access = yield* getFleetAccess(owner!, result.fleetId);
        return change
          ? yield* updateFleetAccess(owner!, result.fleetId, {
              subject: result.ownerId,
              version: access.version,
              ...change,
              pairing: false,
              providers: false,
            })
          : access;
      }).pipe(Effect.provide(databaseLayer(url))),
    services: (result) =>
      replaceFleetServices(result.fleetId, {}).pipe(Effect.provide(databaseLayer(url))),
    bootstrap: (result) =>
      bootstrapFleetAccess(result.fleetId, initialGrants(result)).pipe(
        Effect.provide(databaseLayer(url)),
      ),

    setDesktopUrl: (id) =>
      withDb((db) =>
        Effect.gen(function* () {
          yield* db
            .update(postgres.fleets)
            .set({ fleetApiUrl: "https://desktop.example.com" })
            .where(eq(postgres.fleets.id, id));
        }),
      ),
    deactivateOwner: (externalId) =>
      withDb((db) =>
        Effect.gen(function* () {
          const [organisation] = yield* db
            .select({ id: postgres.organisations.id })
            .from(postgres.organisations)
            .where(eq(postgres.organisations.externalId, externalId));
          yield* db
            .update(postgres.users)
            .set({ active: false })
            .where(
              and(
                eq(postgres.users.organisationId, organisation!.id),
                isNull(postgres.users.agentRank),
                eq(postgres.users.role, "admin"),
              ),
            );
        }),
      ),
    addCrew: (result, name, service) =>
      Effect.gen(function* () {
        const db = yield* Database;
        const row = crewRow(result, name);
        yield* db.insert(postgres.users).values(row);
        if (!service) return;
        const [owner] = yield* db
          .select()
          .from(postgres.users)
          .where(eq(postgres.users.id, result.ownerId));
        const project = yield* createProject(owner!, { key: "SVC", name: "Service" });
        yield* db.insert(postgres.serviceAgents).values({
          organisationId: result.organisationId,
          userId: row.id,
          projectId: project.id,
          assigneeId: result.ownerId,
          createdById: result.ownerId,
        });
      }).pipe(Effect.provide(databaseLayer(url))),
    addShip: (result, name, channel) =>
      withDb((db) =>
        Effect.gen(function* () {
          yield* db.insert(postgres.ships).values({
            organisationId: result.organisationId,
            fleetId: result.fleetId,
            name,
            channel,
          });
        }),
      ),
    addCaptain: (result, name, ship) =>
      withDb((db) =>
        Effect.gen(function* () {
          const [row] = yield* db
            .insert(postgres.ships)
            .values({
              organisationId: result.organisationId,
              fleetId: result.fleetId,
              name: ship,
              channel: null,
            })
            .returning({ id: postgres.ships.id });
          yield* db
            .insert(postgres.users)
            .values({ ...crewRow(result, name, "captain"), agentShip: ship, agentShipId: row!.id });
        }),
      ),
    moveAgent: (agentId, shipId, ship) =>
      withDb((db) =>
        Effect.gen(function* () {
          yield* db
            .update(postgres.users)
            .set({ agentShipId: shipId, agentShip: ship })
            .where(eq(postgres.users.id, agentId));
        }),
      ),
    snapshot,
  };
}

export type Scenario = [string, (a: Adapter) => Effect.Effect<void, unknown>];

/** Run each scenario on SQLite, and on PostgreSQL when a test database is configured. */
export function runScenarios(title: string, database: string, scenarios: readonly Scenario[]) {
  describe(`${title} on SQLite`, () => {
    for (const [name, body] of scenarios) {
      test(name, () => withSqlite((db) => body(sqliteAdapter(db))));
    }
  });

  describe.skipIf(!testDatabase)(`${title} on PostgreSQL`, () => {
    let isolated: Awaited<ReturnType<typeof isolatedDatabase>>;
    beforeAll(async () => {
      isolated = await isolatedDatabase(database);
    });
    afterAll(async () => {
      await isolated?.drop();
    });

    for (const [name, body] of scenarios) {
      test(name, () => Effect.runPromise(body(postgresAdapter(isolated.url))));
    }
  });
}
