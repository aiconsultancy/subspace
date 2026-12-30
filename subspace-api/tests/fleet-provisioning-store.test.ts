import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import * as sqlite from "../src/db/sqlite-schema";
import { keyOnlySubject } from "../src/identity";
import { BootstrapRefused } from "../src/pairing-owner";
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
 * Fleet provisioning on a migrated SQLite file and a migrated PostgreSQL database, through the
 * same scenarios. Each case provisions in its own organisation, with fictional people and names,
 * and each refusal must leave every table as it was.
 */

const reserved = new Set<string>();

type Provisioned = Effect.Success<ReturnType<typeof provisionFleet>>;

type Snapshot = {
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

function specFor(organisation: string, slug = "example"): FleetProvisionInput {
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
const withCaptains = (spec: FleetProvisionInput, captains: readonly [string, string][]) => ({
  ...spec,
  captains: captains.map(([name, ship]) => captain(spec.fleet.slug, name, ship)),
});

const agentNamed = (state: Snapshot, name: string) =>
  state.agents.find((agent) => agent.displayName === name)!;
const shipNamed = (state: Snapshot, name: string) =>
  state.ships.find((ship) => ship.name === name)!;

const crewRow = (result: Provisioned, name: string) => {
  const id = crypto.randomUUID();
  return {
    id,
    organisationId: result.organisationId,
    subject: keyOnlySubject(id),
    displayName: name,
    agentRank: "crew" as const,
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
        grants: grants.length,
        audits: audits.map((row) => row.action).toSorted(),
        auditRows: byId(audits),
      } satisfies Snapshot;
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
                active: u.active,
                deactivatedAt: u.deactivatedAt ? new Date(u.deactivatedAt).getTime() : null,
                deactivatedById: u.deactivatedById,
                version: u.version,
              })),
          ),
          initiatives: byId(
            initiatives.map((i) => ({ id: i.id, name: i.name, fleetId: i.fleetId })),
          ),
          grants: grants.length,
          audits: audits.map((row) => row.action).toSorted(),
          auditRows: byId(audits),
        } satisfies Snapshot;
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

const scenarios: Array<[string, (a: Adapter) => Effect.Effect<void, unknown>]> = [
  [
    "deactivates the officers the roster leaves out only when asked, and never another fleet's",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const full = withCaptains(specFor(externalId), [
          ["vireo", "Vireo"],
          ["ouzel", "Ouzel"],
        ]);
        const first = yield* a.provision(full);
        yield* a.provision(withCaptains(specFor(externalId, "other"), [["kestrel", "Kestrel"]]));
        const before = yield* a.snapshot(externalId);
        const short = withCaptains(specFor(externalId), [["vireo", "Vireo"]]);

        // Without the boolean, omission deactivates nothing, as before.
        const kept = yield* a.provision(short);
        expect(kept.officers.map((o) => o.name)).toEqual(["example-atlas", "example-vireo"]);
        const unchanged = yield* a.snapshot(externalId);
        expect(unchanged.agents).toEqual(before.agents);
        expect(unchanged.ships).toEqual(before.ships);

        const retired = yield* a.provision({ ...short, deactivateMissing: true });
        expect(retired.grant.maxUses).toBe(2);
        const after = yield* a.snapshot(externalId);
        const ouzel = agentNamed(after, "example-ouzel");
        expect(ouzel.active).toBe(false);
        expect(shipNamed(after, "Ouzel").channel).toBeNull();
        for (const agent of after.agents)
          if (agent.displayName !== "example-ouzel")
            expect(agent).toEqual(before.agents.find((row) => row.id === agent.id)!);
        expect(after.ships.filter((ship) => ship.name !== "Ouzel")).toEqual(
          before.ships.filter((ship) => ship.name !== "Ouzel"),
        );
        const added = after.auditRows.filter(
          (row) => !unchanged.auditRows.some((old) => old.id === row.id),
        );
        expect(added.map((row) => row.action).toSorted()).toEqual([
          "agentDeactivated",
          "enrolmentTokenCreated",
          "shipUpdated",
        ]);
        expect(added.find((row) => row.action === "agentDeactivated")).toMatchObject({
          entityId: ouzel.id,
          changes: { fleetId: first.fleetId, rank: "captain", active: false },
        });

        // Run again: nothing more changes.
        yield* a.provision({ ...short, deactivateMissing: true });
        const again = yield* a.snapshot(externalId);
        expect(again.agents).toEqual(after.agents);
        expect(again.ships).toEqual(after.ships);
      }),
  ],
  [
    "refuses an officer who returns after deactivateMissing, leaving every table as it was",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const full = withCaptains(specFor(externalId), [
          ["vireo", "Vireo"],
          ["ouzel", "Ouzel"],
        ]);
        yield* a.provision(full);
        yield* a.provision({
          ...withCaptains(specFor(externalId), [["vireo", "Vireo"]]),
          deactivateMissing: true,
        });
        const before = yield* a.snapshot(externalId);
        const refusal = yield* Effect.flip(a.provision({ ...full, deactivateMissing: true }));
        expect(refusal).toMatchObject({
          status: 409,
          detail: "Agent 'example-ouzel' is deactivated. Ask an administrator to reactivate it.",
        });
        expect(yield* a.snapshot(externalId)).toEqual(before);
      }),
  ],
  [
    "reports the owner's allocated username",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const result = yield* a.provision(specFor(externalId));
        const state = yield* a.snapshot(externalId);
        expect(typeof result.ownerUsername).toBe("string");
        expect(result.ownerUsername).toBe(state.ownerUsername);
        expect((yield* a.provision(specFor(externalId))).ownerUsername).toBe(state.ownerUsername);
      }),
  ],
  [
    "renames a captain's ship in place, and swaps ships for captains who swap names",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const before = yield* a.snapshot(externalId);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo Two"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const renamed = yield* a.snapshot(externalId);
        expect(renamed.ships.length).toBe(2);
        expect(shipNamed(renamed, "Vireo Two").id).toBe(shipNamed(before, "Vireo").id);
        expect(agentNamed(renamed, "example-vireo")).toMatchObject({
          agentShip: "Vireo Two",
          agentShipId: shipNamed(before, "Vireo").id,
        });

        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Ouzel"],
            ["ouzel", "Vireo Two"],
          ]),
        );
        const swapped = yield* a.snapshot(externalId);
        expect(swapped.ships.map(({ id, name }) => ({ id, name }))).toEqual(
          renamed.ships.map(({ id, name }) => ({ id, name })),
        );
        expect(agentNamed(swapped, "example-vireo").agentShipId).toBe(
          shipNamed(renamed, "Ouzel").id,
        );
        expect(agentNamed(swapped, "example-ouzel").agentShipId).toBe(
          shipNamed(renamed, "Vireo Two").id,
        );
        expect(shipNamed(swapped, "Ouzel").channel).toBe("#example-vireo");
      }),
  ],
  [
    "renames a captain's ship only when no listed captain names it, and creates one otherwise",
    (a) =>
      Effect.gen(function* () {
        const ids = (state: Snapshot) => ({
          Vireo: shipNamed(state, "Vireo").id,
          Ouzel: state.ships.find((ship) => ship.name === "Ouzel")?.id ?? "",
        });
        const shipOf = (state: Snapshot, name: string) =>
          state.ships.find((ship) => ship.id === agentNamed(state, `example-${name}`).agentShipId)!;

        // A name reused: vireo moves to a new ship, and ouzel takes vireo's old one.
        const reused = a.organisation();
        yield* a.provision(withCaptains(specFor(reused), [["vireo", "Vireo"]]));
        const one = ids(yield* a.snapshot(reused));
        yield* a.provision(
          withCaptains(specFor(reused), [
            ["vireo", "Gamma"],
            ["ouzel", "Vireo"],
          ]),
        );
        const reusedState = yield* a.snapshot(reused);
        expect(shipOf(reusedState, "ouzel").id).toBe(one.Vireo);
        expect(shipOf(reusedState, "vireo").name).toBe("Gamma");
        expect(shipOf(reusedState, "vireo").id).not.toBe(one.Vireo);

        // A chain: vireo takes ouzel's ship by its name, so ouzel gets a new one.
        const chain = a.organisation();
        const spec = specFor(chain);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const two = ids(yield* a.snapshot(chain));
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Ouzel"],
            ["ouzel", "Gamma"],
          ]),
        );
        const chained = yield* a.snapshot(chain);
        expect(shipOf(chained, "vireo").id).toBe(two.Ouzel);
        expect(shipOf(chained, "ouzel").name).toBe("Gamma");
        expect(shipNamed(chained, "Vireo").id).toBe(two.Vireo);

        // Two captains on one ship: the one that keeps its name keeps it, the other gets a new ship.
        const shared = a.organisation();
        const sharedSpec = specFor(shared);
        yield* a.provision(
          withCaptains(sharedSpec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const start = yield* a.snapshot(shared);
        yield* a.moveAgent(
          agentNamed(start, "example-ouzel").id,
          shipNamed(start, "Vireo").id,
          "Vireo",
        );
        yield* a.provision(
          withCaptains(sharedSpec, [
            ["vireo", "Vireo"],
            ["ouzel", "Kestrel"],
          ]),
        );
        const split = yield* a.snapshot(shared);
        expect(shipOf(split, "vireo").id).toBe(shipNamed(start, "Vireo").id);
        expect(shipOf(split, "ouzel").name).toBe("Kestrel");
        // Neither keeps the shared ship's name: the first renames it, the second gets a new one.
        yield* a.moveAgent(
          agentNamed(split, "example-ouzel").id,
          shipNamed(start, "Vireo").id,
          "Vireo",
        );
        yield* a.provision(
          withCaptains(sharedSpec, [
            ["vireo", "Heron"],
            ["ouzel", "Wren"],
          ]),
        );
        const both = yield* a.snapshot(shared);
        expect(shipOf(both, "vireo")).toMatchObject({
          id: shipNamed(start, "Vireo").id,
          name: "Heron",
        });
        expect(shipOf(both, "ouzel").name).toBe("Wren");
        expect(shipOf(both, "ouzel").id).not.toBe(shipNamed(start, "Vireo").id);
      }),
  ],
  [
    "clears the channel of every ship the roster vacates, and lets a new captain take a leaver's ship",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        yield* a.provision(
          withCaptains(spec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const before = yield* a.snapshot(externalId);
        // Ouzel leaves and vireo moves onto its ship: vireo's old ship is vacated.
        yield* a.provision({
          ...withCaptains(spec, [["vireo", "Ouzel"]]),
          deactivateMissing: true,
        });
        const moved = yield* a.snapshot(externalId);
        expect(shipNamed(moved, "Vireo").channel).toBeNull();
        expect(shipNamed(moved, "Ouzel")).toMatchObject({
          id: shipNamed(before, "Ouzel").id,
          channel: "#example-vireo",
        });
        expect(agentNamed(moved, "example-ouzel").active).toBe(false);

        // A new captain takes the ship of one who leaves: it keeps its channel, the new one's.
        const other = a.organisation();
        const otherSpec = specFor(other);
        yield* a.provision(
          withCaptains(otherSpec, [
            ["vireo", "Vireo"],
            ["ouzel", "Ouzel"],
          ]),
        );
        const start = yield* a.snapshot(other);
        yield* a.provision({
          ...withCaptains(otherSpec, [
            ["vireo", "Vireo"],
            ["kestrel", "Ouzel"],
          ]),
          deactivateMissing: true,
        });
        const replaced = yield* a.snapshot(other);
        expect(shipNamed(replaced, "Ouzel")).toMatchObject({
          id: shipNamed(start, "Ouzel").id,
          channel: "#example-kestrel",
        });
        expect(agentNamed(replaced, "example-ouzel").active).toBe(false);
      }),
  ],
  [
    "deactivates only this fleet's officers, crew and service identities untouched, and a replaced rear admiral",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = withCaptains(specFor(externalId), [["vireo", "Vireo"]]);
        const first = yield* a.provision(spec);
        yield* a.addCrew(first, "example-crew", false);
        yield* a.addCrew(first, "example-service", true);
        const before = yield* a.snapshot(externalId);
        yield* a.provision({
          ...spec,
          rearAdmiral: { name: "example-lyra", ircNick: "example-lyra", model: "example-model" },
          deactivateMissing: true,
        });
        const after = yield* a.snapshot(externalId);
        for (const name of ["example-crew", "example-service", "example-vireo"])
          expect(agentNamed(after, name)).toEqual(agentNamed(before, name));
        expect(agentNamed(after, "example-lyra").active).toBe(true);
        const old = agentNamed(after, "example-atlas");
        expect(old).toMatchObject({ active: false, deactivatedById: first.ownerId });
        expect(typeof old.deactivatedAt).toBe("number");
      }),
  ],
  [
    "provisions a fresh fleet, and a rerun reuses every record without new fleet, ship or officer rows",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const start = Date.now();
        const first = yield* a.provision(spec);
        const lifetime = Date.parse(first.grant.expiresAt) - start;
        expect(lifetime).toBeGreaterThan(3_600_000 - 60_000);
        expect(lifetime).toBeLessThanOrEqual(3_600_000 + 60_000);
        expect(first.ownerCreated).toBe(true);
        expect(first.grant.maxUses).toBe(2);
        expect(first.officers.map((officer) => officer.name)).toEqual([
          spec.rearAdmiral.name,
          spec.captains[0]!.name,
        ]);
        const afterFirst = yield* a.snapshot(externalId);
        expect(afterFirst.audits).toEqual([
          "agentRegistered",
          "agentRegistered",
          "enrolmentTokenCreated",
          "fleetCreated",
          "fleetInitiativeCreated",
          "initiative.memberAdded",
          "memberRegistered",
          "shipCreated",
        ]);
        for (const row of afterFirst.auditRows.filter(
          (row) => row.action !== "initiative.memberAdded",
        )) {
          expect(row).toMatchObject({
            organisationId: first.organisationId,
            actorType: "integration",
            actorId: null,
            actorDisplayName: "Fleet provisioning",
            actorRank: null,
            source: "cli",
            projectId: null,
          });
        }
        expect(afterFirst.auditRows.find((row) => row.action === "fleetCreated")).toMatchObject({
          entityType: "Fleet",
          entityId: first.fleetId,
          summary: "Reconciled the fleet on the API host.",
          changes: { slug: spec.fleet.slug, version: 1 },
        });
        expect(
          afterFirst.auditRows.find((row) => row.action === "enrolmentTokenCreated"),
        ).toMatchObject({
          entityType: "EnrolmentToken",
          entityId: first.grant.id,
          summary: "Issued a fleet enrolment grant on the API host.",
          changes: {
            fleetId: first.fleetId,
            expiresAt: first.grant.expiresAt,
            maxUses: first.grant.maxUses,
          },
        });

        const rerun = yield* a.provision({ ...spec, owner: undefined });
        expect(rerun).toMatchObject({
          ownerCreated: false,
          organisationId: first.organisationId,
          fleetId: first.fleetId,
          initiativeId: first.initiativeId,
          officers: first.officers,
        });
        expect(rerun.grant.id).not.toBe(first.grant.id);
        const afterRerun = yield* a.snapshot(externalId);
        expect(afterRerun.grants).toBe(afterFirst.grants + 1);
        expect({ ...afterRerun, audits: [], auditRows: [], grants: 0 }).toEqual({
          ...afterFirst,
          audits: [],
          auditRows: [],
          grants: 0,
        });
        expect(afterRerun.audits).toEqual(
          [...afterFirst.audits, "enrolmentTokenCreated"].toSorted(),
        );
      }),
  ],
  [
    "bootstraps explicit owner access once and reconciles trusted services independently",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = {
          ...specFor(externalId),
          fleetAccess: {
            bootstrapOwner: {
              role: "fleetAdmin" as const,
              pairing: true,
              providers: false,
              officerCode: true,
            },
            services: { stargate: "https://stargate.example.com", officerCode: true },
          },
        };
        const first = yield* a.provision(spec);
        expect(yield* a.access(first)).toMatchObject({
          role: "fleetAdmin",
          pairing: true,
          officerCode: true,
          providers: false,
          services: { stargate: "https://stargate.example.com", officerCode: true },
        });
        const legacy = yield* a.access(first, { role: "admiral" });
        expect(legacy).toMatchObject({
          officerCode: true,
          grants: [{ officerCode: true, pairing: false }],
        });
        const disabled = yield* a.access(first, { role: "admiral", officerCode: false });
        expect(disabled).toMatchObject({
          officerCode: false,
          version: legacy.version + 1,
          services: { officerCode: true },
          grants: [{ officerCode: false }],
        });
        expect(
          yield* a.access(first, { role: "admiral", officerCode: true }).pipe(Effect.flip),
        ).toMatchObject({ status: 403 });
        expect(
          yield* a.access(first, { role: "observer", officerCode: true }).pipe(Effect.flip),
        ).toMatchObject({ status: 400 });
        const revoked = yield* a.access(first, { role: null });
        expect(revoked).toMatchObject({
          role: "fleetAdmin",
          pairing: false,
          canManage: true,
          grants: [],
        });
        yield* a.provision(spec);
        expect(yield* a.access(first)).toEqual(revoked);
        yield* a.services(first);
        expect(yield* a.access(first)).toMatchObject({
          version: revoked.version + 1,
          role: "fleetAdmin",
          grants: [],
          services: { stargate: null, officerCode: false },
        });
        const snapshot = yield* a.snapshot(externalId);
        expect(snapshot.auditRows).toContainEqual(
          expect.objectContaining({
            action: "fleetAccessChanged",
            changes: expect.objectContaining({ officerCode: true, role: "fleetAdmin" }),
          }),
        );
        expect(
          snapshot.auditRows.filter((row) => row.action === "fleetServicesChanged"),
        ).toHaveLength(2);
        expect(snapshot.auditRows).toContainEqual(
          expect.objectContaining({
            action: "fleetServicesChanged",
            source: "cli",
            actorType: "integration",
            actorId: null,
          }),
        );
      }),
  ],
  [
    "defaults Stargate only from an explicit canonical HTTPS origin and keeps the first registration",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const provision = (fleetApiUrl: string) =>
          a.provision({ ...spec, fleet: { ...spec.fleet, fleetApiUrl } });
        const result = yield* a.provision(spec);
        yield* a.setDesktopUrl(result.fleetId);
        yield* a.provision(spec);
        expect((yield* a.access(result)).services.stargate).toBeNull();
        for (const address of [
          "http://127.0.0.1:8484",
          "https://127.1.2.3",
          "https://[::ffff:7f00:1]",
          "https://local.localhost.",
          "https://stargate.example.com/",
          "https://stargate.example.com/api/v1",
        ]) {
          yield* provision(address);
          expect((yield* a.access(result)).services.stargate).toBeNull();
        }
        const origin = "https://stargate.example.com:8443";
        yield* provision(origin);
        const registered = yield* a.access(result);
        expect(registered.services.stargate).toBe(origin);
        yield* provision("https://other.example.com");
        expect(yield* a.access(result)).toEqual(registered);
      }),
  ],
  [
    "honours an explicit service catalogue and never promotes the stored desktop URL",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const services = { agentsview: "https://agentsview.example.com" };
        const result = yield* a.provision({
          ...spec,
          fleet: { ...spec.fleet, fleetApiUrl: "https://legacy.example.com" },
          fleetAccess: { services },
        });
        const access = yield* a.access(result);
        expect(access.services).toMatchObject({ ...services, stargate: null });
        yield* a.provision(spec);
        yield* a.provision({
          ...spec,
          fleet: { ...spec.fleet, fleetApiUrl: "https://gateway.example.com" },
        });
        expect(yield* a.access(result)).toEqual(access);
      }),
  ],
  [
    "allows one explicit host import for an existing single-owner fleet, even if services are registered",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const existing = yield* a.provision(specFor(externalId));
        yield* a.services(existing);
        expect(yield* a.access(existing)).toMatchObject({
          role: "fleetAdmin",
          canManage: true,
          grants: [],
        });
        yield* a.bootstrap(existing);
        expect(yield* a.access(existing)).toMatchObject({
          role: "fleetAdmin",
          officerCode: false,
          pairing: false,
          providers: false,
        });
        expect(yield* a.access(existing, { role: null })).toMatchObject({
          role: "fleetAdmin",
          grants: [],
        });
        expect(yield* a.bootstrap(existing).pipe(Effect.flip)).toMatchObject({ status: 409 });
        expect(yield* a.access(existing)).toMatchObject({ role: "fleetAdmin", grants: [] });
        const snapshot = yield* a.snapshot(externalId);
        expect(snapshot.auditRows).toContainEqual(
          expect.objectContaining({
            action: "fleetAccessChanged",
            source: "cli",
            actorType: "integration",
            actorId: null,
          }),
        );
      }),
  ],
  [
    "reconciles drift in the fleet, a ship and an officer, bumping each version once",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        const first = yield* a.provision(spec);
        const captain = spec.captains[0]!;
        const changed = yield* a.provision({
          ...spec,
          owner: undefined,
          fleet: { ...spec.fleet, ircHost: "new-irc.example.com" },
          captains: [{ ...captain, model: "new-example-model", channel: "#example-vireo-2" }],
        });
        expect(changed).toMatchObject({
          fleetId: first.fleetId,
          initiativeId: first.initiativeId,
          officers: first.officers,
        });
        const state = yield* a.snapshot(externalId);
        expect(state.fleets).toEqual([
          expect.objectContaining({
            id: first.fleetId,
            ircHost: "new-irc.example.com",
            version: 2,
          }),
        ]);
        expect(state.ships).toEqual([
          expect.objectContaining({ name: "Vireo", channel: "#example-vireo-2", version: 2 }),
        ]);
        expect(state.agents.find((agent) => agent.id === first.officers[1]!.id)).toMatchObject({
          agentModel: "new-example-model",
          version: 2,
        });
        expect(state.audits).toContain("fleetUpdated");
        expect(state.audits).toContain("shipUpdated");
        expect(state.audits).toContain("agentUpdated");
      }),
  ],
  [
    "refuses an inactive owner and leaves every table as it was",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const spec = specFor(externalId);
        yield* a.provision(spec);
        yield* a.deactivateOwner(externalId);
        const before = yield* a.snapshot(externalId);
        const refusal = yield* Effect.flip(a.provision({ ...spec, owner: undefined }));
        expect(refusal).toBeInstanceOf(BootstrapRefused);
        expect((refusal as Error).message).toContain("is deactivated");
        expect(yield* a.snapshot(externalId)).toEqual(before);
      }),
  ],
  [
    "rolls back a late refusal to adopt another fleet's initiative, then adopts it explicitly",
    (a) =>
      Effect.gen(function* () {
        const externalId = a.organisation();
        const first = yield* a.provision(specFor(externalId, "first"));
        const second = specFor(externalId, "second");
        const before = yield* a.snapshot(externalId);
        const refusal = yield* Effect.flip(
          a.provision({ ...second, initiative: { id: first.initiativeId } }),
        );
        expect((refusal as Error).message).toBe(
          "This initiative is assigned to another fleet. Explicitly adopt it to join it.",
        );
        expect(yield* a.snapshot(externalId)).toEqual(before);

        const adopted = yield* a.provision({
          ...second,
          initiative: { id: first.initiativeId, adopt: true },
        });
        expect(adopted.initiativeId).toBe(first.initiativeId);
        const state = yield* a.snapshot(externalId);
        expect(state.initiatives.find((row) => row.id === first.initiativeId)?.fleetId).toBe(
          first.fleetId,
        );
        expect(state.audits).toContain("initiativeFleetAssigned");
      }),
  ],
];

describe("fleet provisioning on SQLite", () => {
  for (const [name, body] of scenarios) {
    test(name, () => withSqlite((db) => body(sqliteAdapter(db))));
  }
});

describe.skipIf(!testDatabase)("fleet provisioning on PostgreSQL", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  beforeAll(async () => {
    database = await isolatedDatabase("fleet_provisioning_store");
  });
  afterAll(async () => {
    await database?.drop();
  });

  for (const [name, body] of scenarios) {
    test(name, () => Effect.runPromise(body(postgresAdapter(database.url))));
  }
});
