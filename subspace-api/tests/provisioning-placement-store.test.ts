import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import type { ProvisioningPlacementStore } from "../src/stores/provisioning-placement/contract";
import {
  checkProjectsWith,
  reconcileInitiativeWith,
} from "../src/stores/provisioning-placement/policy";
import { provisioningPlacementPostgres } from "../src/stores/provisioning-placement/postgres";
import { provisioningPlacementSqlite } from "../src/stores/provisioning-placement/sqlite";
import { BootstrapRefused } from "../src/stores/owner-bootstrap/policy";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const ids = {
  org: crypto.randomUUID(),
  admin: crypto.randomUUID(),
  alpha: crypto.randomUUID(),
  bravo: crypto.randomUUID(),
  charlie: crypto.randomUUID(),
  alphaInitiative: crypto.randomUUID(),
  archivedCharlie: crypto.randomUUID(),
  archivedProposal: crypto.randomUUID(),
  bravoProposal: crypto.randomUUID(),
  webInitiative: crypto.randomUUID(),
  looseInitiative: crypto.randomUUID(),
  webProject: crypto.randomUUID(),
  legacyProject: crypto.randomUUID(),
  looseProject: crypto.randomUUID(),
  webState: crypto.randomUUID(),
  legacyState: crypto.randomUUID(),
  looseState: crypto.randomUUID(),
};

const at = new Date("2026-11-01T00:00:00.000Z");
const fleet = (id: string) => ({ organisationId: ids.org, id });
const alphaSpec = (initiative?: { id: string; adopt?: boolean }) => ({
  fleet: { name: "Alpha fleet", starbaseChannel: "#alpha-starbase" },
  initiative,
});
const charlieSpec = () => ({
  fleet: { name: "Charlie fleet", starbaseChannel: "#charlie-starbase" },
});

const seed = {
  organisations: [{ id: ids.org, provider: "dev" as const, externalId: ids.org }],
  users: [
    {
      id: ids.admin,
      organisationId: ids.org,
      subject: "admin@example.com",
      displayName: "Ada Admin",
      role: "admin" as const,
    },
  ],
  fleets: [
    { id: ids.alpha, organisationId: ids.org, slug: "alpha", name: "Alpha fleet", version: 1 },
    { id: ids.bravo, organisationId: ids.org, slug: "bravo", name: "Bravo fleet", version: 1 },
    {
      id: ids.charlie,
      organisationId: ids.org,
      slug: "charlie",
      name: "Charlie fleet",
      version: 1,
    },
  ],
  initiatives: [
    {
      id: ids.alphaInitiative,
      organisationId: ids.org,
      ownerId: ids.admin,
      name: "Alpha fleet",
      fleetId: ids.alpha,
    },
    {
      id: ids.archivedCharlie,
      organisationId: ids.org,
      ownerId: ids.admin,
      name: "Charlie fleet",
      archived: true,
    },
    {
      id: ids.archivedProposal,
      organisationId: ids.org,
      ownerId: ids.admin,
      name: "Delta proposal",
      archived: true,
    },
    {
      id: ids.bravoProposal,
      organisationId: ids.org,
      ownerId: ids.admin,
      name: "Bravo proposal",
      fleetId: ids.bravo,
    },
    {
      id: ids.webInitiative,
      organisationId: ids.org,
      ownerId: ids.admin,
      name: "Web work",
      parentId: ids.alphaInitiative,
    },
    { id: ids.looseInitiative, organisationId: ids.org, ownerId: ids.admin, name: "Loose work" },
  ],
  projects: [
    {
      id: ids.webProject,
      organisationId: ids.org,
      key: "WEB",
      name: "Web",
      leadId: ids.admin,
      createdByUserId: ids.admin,
      defaultStateId: ids.webState,
      initiativeId: ids.webInitiative,
    },
    {
      id: ids.legacyProject,
      organisationId: ids.org,
      key: "OLD",
      name: "Old",
      leadId: ids.admin,
      createdByUserId: ids.admin,
      defaultStateId: ids.legacyState,
      initiativeId: ids.looseInitiative,
      archivedAt: at,
      archivedByUserId: ids.admin,
    },
    {
      id: ids.looseProject,
      organisationId: ids.org,
      key: "LOO",
      name: "Loose",
      leadId: ids.admin,
      createdByUserId: ids.admin,
      defaultStateId: ids.looseState,
      initiativeId: ids.looseInitiative,
    },
  ],
  states: [
    {
      id: ids.webState,
      organisationId: ids.org,
      projectId: ids.webProject,
      name: "Todo",
      type: "unstarted" as const,
      position: 0,
    },
    {
      id: ids.legacyState,
      organisationId: ids.org,
      projectId: ids.legacyProject,
      name: "Todo",
      type: "unstarted" as const,
      position: 0,
    },
    {
      id: ids.looseState,
      organisationId: ids.org,
      projectId: ids.looseProject,
      name: "Todo",
      type: "unstarted" as const,
      position: 0,
    },
  ],
  repositories: [
    { organisationId: ids.org, projectId: ids.webProject, repository: "acme/api" },
    { organisationId: ids.org, projectId: ids.legacyProject, repository: "acme/legacy" },
    { organisationId: ids.org, projectId: ids.looseProject, repository: "acme/loose" },
    { organisationId: ids.org, projectId: ids.webProject, repository: "acme/web-extra" },
    { organisationId: ids.org, projectId: ids.looseProject, repository: "acme/loose-extra" },
  ],
};

type Run = <A>(
  work: (store: ProvisioningPlacementStore, owner: Member) => Effect.Effect<A, unknown>,
) => Effect.Effect<A, unknown>;

type Adapter = {
  readonly seed: () => Effect.Effect<void, unknown>;
  readonly run: Run;
  readonly state: () => Effect.Effect<State, unknown>;
};

type State = {
  readonly initiatives: readonly {
    readonly id: string;
    readonly name: string;
    readonly fleetId: string | null;
    readonly archived: boolean;
  }[];
  readonly audits: readonly string[];
};

const sortedState = (state: State): State => ({
  initiatives: [...state.initiatives].sort((a, b) => a.id.localeCompare(b.id)),
  audits: [...state.audits].sort(),
});

function sqliteAdapter(db: SqliteDatabase): Adapter {
  return {
    seed: () =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.insert(sqlite.organisations).values(seed.organisations);
          yield* tx.insert(sqlite.users).values(seed.users);
          yield* tx.insert(sqlite.fleets).values(seed.fleets);
          yield* tx.insert(sqlite.initiatives).values(seed.initiatives);
          yield* tx.insert(sqlite.projects).values(seed.projects);
          yield* tx
            .insert(sqlite.states)
            .values(seed.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
          yield* tx.insert(sqlite.projectRepositories).values(seed.repositories);
        }),
      ),
    run: (work) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [owner] = yield* tx
            .select()
            .from(sqlite.users)
            .where(eq(sqlite.users.id, ids.admin));
          return yield* work(
            provisioningPlacementSqlite(tx, () => Effect.void),
            owner!,
          );
        }),
      ),
    state: () =>
      Effect.gen(function* () {
        const initiatives = yield* db
          .select({
            id: sqlite.initiatives.id,
            name: sqlite.initiatives.name,
            fleetId: sqlite.initiatives.fleetId,
            archived: sqlite.initiatives.archived,
          })
          .from(sqlite.initiatives);
        const audits = yield* db.select({ action: sqlite.auditLogs.action }).from(sqlite.auditLogs);
        return sortedState({
          initiatives: initiatives.map((row) => ({ ...row, archived: Boolean(row.archived) })),
          audits: audits.map((row) => row.action),
        });
      }),
  };
}

function postgresAdapter(db: Parameters<typeof provisioningPlacementPostgres>[0]): Adapter {
  return {
    seed: () =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* tx.insert(postgres.organisations).values(seed.organisations);
          yield* tx.insert(postgres.users).values(seed.users);
          yield* tx.insert(postgres.fleets).values(seed.fleets);
          yield* tx.insert(postgres.initiatives).values(seed.initiatives);
          yield* tx.insert(postgres.projects).values(seed.projects);
          yield* tx.insert(postgres.states).values(seed.states);
          yield* tx.insert(postgres.projectRepositories).values(seed.repositories);
        }),
      ),
    run: (work) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const [owner] = yield* tx
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, ids.admin));
          return yield* work(provisioningPlacementPostgres(tx), owner!);
        }),
      ),
    state: () =>
      Effect.gen(function* () {
        const initiatives = yield* db
          .select({
            id: postgres.initiatives.id,
            name: postgres.initiatives.name,
            fleetId: postgres.initiatives.fleetId,
            archived: postgres.initiatives.archived,
          })
          .from(postgres.initiatives);
        const audits = yield* db
          .select({ action: postgres.auditLogs.action })
          .from(postgres.auditLogs);
        return sortedState({
          initiatives,
          audits: audits.map((row) => row.action),
        });
      }),
  };
}

const scenarios: Array<[string, (a: Adapter) => Effect.Effect<void, unknown>]> = [
  [
    "reuses the fleet's own initiative of its name without a write",
    (a) =>
      Effect.gen(function* () {
        const before = yield* a.state();
        const id = yield* a.run((store, owner) =>
          reconcileInitiativeWith(store, owner, fleet(ids.alpha), alphaSpec()),
        );
        expect(id).toBe(ids.alphaInitiative);
        expect(yield* a.state()).toEqual(before);
      }),
  ],
  [
    "creates the fleet initiative when only an archived one of its name exists",
    (a) =>
      Effect.gen(function* () {
        const id = yield* a.run((store, owner) =>
          reconcileInitiativeWith(store, owner, fleet(ids.charlie), charlieSpec()),
        );
        expect(id).not.toBe(ids.archivedCharlie);
        const state = yield* a.state();
        expect(state.initiatives.find((row) => row.id === id)?.fleetId).toBe(ids.charlie);
        expect(state.audits).toContain("fleetInitiativeCreated");
      }),
  ],
  [
    "refuses an archived proposal named by ID and writes nothing",
    (a) =>
      Effect.gen(function* () {
        const before = yield* a.state();
        const error = yield* a
          .run((store, owner) =>
            reconcileInitiativeWith(
              store,
              owner,
              fleet(ids.alpha),
              alphaSpec({ id: ids.archivedProposal }),
            ),
          )
          .pipe(Effect.catch((cause) => Effect.succeed(cause)));
        expect(error).toBeInstanceOf(BootstrapRefused);
        expect((error as Error).message).toBe(
          "Unarchive the initiative branch before provisioning.",
        );
        expect(yield* a.state()).toEqual(before);
      }),
  ],
  [
    "preserves the primary fleet and audits when another fleet explicitly adopts the initiative",
    (a) =>
      Effect.gen(function* () {
        const error = yield* a
          .run((store, owner) =>
            reconcileInitiativeWith(
              store,
              owner,
              fleet(ids.alpha),
              alphaSpec({ id: ids.bravoProposal }),
            ),
          )
          .pipe(Effect.catch((cause) => Effect.succeed(cause)));
        expect((error as Error).message).toBe(
          "This initiative is assigned to another fleet. Explicitly adopt it to join it.",
        );
        const id = yield* a.run((store, owner) =>
          reconcileInitiativeWith(
            store,
            owner,
            fleet(ids.alpha),
            alphaSpec({ id: ids.bravoProposal, adopt: true }),
          ),
        );
        expect(id).toBe(ids.bravoProposal);
        const state = yield* a.state();
        expect(state.initiatives.find((row) => row.id === ids.bravoProposal)?.fleetId).toBe(
          ids.bravo,
        );
        expect(state.audits).toContain("initiativeFleetAssigned");
      }),
  ],
  [
    "checks only active projects of the requested repositories, with their fleets",
    (a) =>
      Effect.gen(function* () {
        const checks = yield* a.run((store) =>
          checkProjectsWith(store, ids.org, ["Acme/API", "acme/loose", "acme/legacy"]),
        );
        expect(
          checks.map(({ repository, id, key, fleetId }) => ({ repository, id, key, fleetId })),
        ).toEqual([
          { repository: "acme/api", id: ids.webProject, key: "WEB", fleetId: ids.alpha },
          { repository: "acme/loose", id: ids.looseProject, key: "LOO", fleetId: null },
        ]);
      }),
  ],
  [
    "preserves every repository mapping in request order for inherited and unassigned projects",
    (a) =>
      Effect.gen(function* () {
        const checks = yield* a.run((store) =>
          checkProjectsWith(store, ids.org, [
            "acme/loose",
            "Acme/API",
            "acme/loose-extra",
            "acme/web-extra",
          ]),
        );
        expect(checks).toEqual([
          { repository: "acme/loose", id: ids.looseProject, key: "LOO", fleetId: null },
          { repository: "acme/api", id: ids.webProject, key: "WEB", fleetId: ids.alpha },
          { repository: "acme/loose-extra", id: ids.looseProject, key: "LOO", fleetId: null },
          { repository: "acme/web-extra", id: ids.webProject, key: "WEB", fleetId: ids.alpha },
        ]);
      }),
  ],
  [
    "rolls back the initiative and its audit when the transaction fails",
    (a) =>
      Effect.gen(function* () {
        const before = yield* a.state();
        yield* a
          .run((store, owner) =>
            reconcileInitiativeWith(store, owner, fleet(ids.charlie), charlieSpec()).pipe(
              Effect.andThen(Effect.fail(new Error("rollback"))),
            ),
          )
          .pipe(Effect.catch(() => Effect.void));
        expect(yield* a.state()).toEqual(before);
      }),
  ],
];

const sqliteHarness = (body: (adapter: Adapter) => Effect.Effect<void, unknown>) =>
  withSqlite((db) => {
    const adapter = sqliteAdapter(db);
    return Effect.andThen(adapter.seed(), body(adapter));
  });

describe("SQLite provisioning placement", () => {
  for (const [name, body] of scenarios) {
    test(name, () => sqliteHarness(body));
  }
});

const postgresHarness = async (body: (adapter: Adapter) => Effect.Effect<void, unknown>) => {
  const database = await isolatedDatabase("provisioning_placement");
  try {
    await Effect.runPromise(
      Effect.flatMap(Database, (db) => {
        const adapter = postgresAdapter(db);
        return Effect.andThen(adapter.seed(), body(adapter));
      }).pipe(Effect.provide(databaseLayer(database.url))),
    );
  } finally {
    await database.drop();
  }
};

describe.skipIf(!testDatabase)("PostgreSQL provisioning placement", () => {
  for (const [name, body] of scenarios) {
    test(name, () => postgresHarness(body));
  }
});
