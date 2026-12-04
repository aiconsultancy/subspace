import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { lockIssues } from "../src/issues";
import * as postgres from "../src/schema";
import { lookupIssuePostgres } from "../src/stores/issue-lookup/postgres";
import { lookupIssueSqlite } from "../src/stores/issue-lookup/sqlite";
import type {
  IssueRelationWriteStore,
  RelationReferences,
} from "../src/stores/issue-relation-writes/contract";
import { replaceIssueRelationsWith } from "../src/stores/issue-relation-writes/policy";
import { issueRelationWritesPostgres } from "../src/stores/issue-relation-writes/postgres";
import { issueRelationWritesSqlite } from "../src/stores/issue-relation-writes/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type Kind = "blocks" | "relatedTo" | "duplicateOf";
type Edge = { readonly kind: Kind; readonly sourceId: string; readonly targetId: string };
type Change = {
  readonly add?: RelationReferences | null;
  readonly remove?: RelationReferences | null;
  readonly duplicateOf?: string | null;
};
type Records = { readonly audits: number; readonly activities: number };
type Name =
  | "A"
  | "B"
  | "C"
  | "STARTED"
  | "ARCHIVED"
  | "TRACKER"
  | "NODUP_ONE"
  | "NODUP_TWO"
  | "FOREIGN";

const names: readonly Name[] = [
  "A",
  "B",
  "C",
  "STARTED",
  "ARCHIVED",
  "TRACKER",
  "NODUP_ONE",
  "NODUP_TWO",
  "FOREIGN",
];

const layout: Record<
  Name,
  {
    readonly identifier: string;
    readonly project: "main" | "nodup" | "foreign";
    readonly state: "todo" | "started" | "nodupTodo" | "foreignTodo";
    readonly type?: "tracker";
    readonly archived?: boolean;
  }
> = {
  A: { identifier: "MAIN-1", project: "main", state: "todo" },
  B: { identifier: "MAIN-2", project: "main", state: "todo" },
  C: { identifier: "MAIN-3", project: "main", state: "todo" },
  STARTED: { identifier: "MAIN-4", project: "main", state: "started" },
  ARCHIVED: { identifier: "MAIN-5", project: "main", state: "todo", archived: true },
  TRACKER: { identifier: "MAIN-6", project: "main", state: "todo", type: "tracker" },
  NODUP_ONE: { identifier: "NODUP-1", project: "nodup", state: "nodupTodo" },
  NODUP_TWO: { identifier: "NODUP-2", project: "nodup", state: "nodupTodo" },
  FOREIGN: { identifier: "FOR-1", project: "foreign", state: "foreignTodo" },
};

type Fixture = {
  readonly org: string;
  readonly foreignOrg: string;
  readonly writer: string;
  readonly foreignWriter: string;
  readonly projects: { readonly main: string; readonly nodup: string; readonly foreign: string };
  readonly state: {
    readonly todo: string;
    readonly started: string;
    readonly duplicate: string;
    readonly lateDuplicate: string;
    readonly nodupTodo: string;
    readonly foreignTodo: string;
  };
  readonly issue: Record<Name, { readonly id: string; readonly identifier: string }>;
};

type Backend = {
  readonly seed: Effect.Effect<Fixture, unknown>;
  readonly mutate: (
    organisationId: string,
    use: (store: IssueRelationWriteStore) => Effect.Effect<void, unknown>,
  ) => Effect.Effect<void, unknown>;
  readonly link: (
    organisationId: string,
    kind: Kind,
    sourceId: string,
    targetId: string,
  ) => Effect.Effect<void, unknown>;
  readonly write: (
    organisationId: string,
    reference: string,
    change: Change,
  ) => Effect.Effect<void, unknown>;
  readonly edges: (organisationId: string) => Effect.Effect<readonly Edge[], unknown>;
  readonly issue: (
    organisationId: string,
    reference: string,
  ) => Effect.Effect<
    { readonly id: string; readonly stateId: string; readonly version: number } | undefined,
    unknown
  >;
  readonly records: (organisationId: string) => Effect.Effect<Records, unknown>;
};

type Engine = {
  readonly name: string;
  readonly skip: boolean;
  readonly run: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;
};

const id = () => crypto.randomUUID();

function plan(): Fixture {
  return {
    org: id(),
    foreignOrg: id(),
    writer: id(),
    foreignWriter: id(),
    projects: { main: id(), nodup: id(), foreign: id() },
    state: {
      todo: id(),
      started: id(),
      duplicate: id(),
      lateDuplicate: id(),
      nodupTodo: id(),
      foreignTodo: id(),
    },
    issue: Object.fromEntries(
      names.map((name) => [name, { id: id(), identifier: layout[name].identifier }]),
    ) as Fixture["issue"],
  };
}

function seedSqlite(db: SqliteDatabase): Effect.Effect<Fixture, unknown> {
  return Effect.gen(function* () {
    const fx = plan();
    yield* db.insert(sqlite.organisations).values([
      { id: fx.org, provider: "dev", externalId: `relation-writes-${fx.org}` },
      { id: fx.foreignOrg, provider: "dev", externalId: `relation-writes-${fx.foreignOrg}` },
    ]);
    yield* db.insert(sqlite.users).values([
      {
        id: fx.writer,
        organisationId: fx.org,
        subject: `${fx.writer}@example.com`,
        displayName: "Relation Writer",
      },
      {
        id: fx.foreignWriter,
        organisationId: fx.foreignOrg,
        subject: `${fx.foreignWriter}@example.com`,
        displayName: "Foreign Writer",
      },
    ]);
    yield* db.insert(sqlite.projects).values([
      {
        id: fx.projects.main,
        organisationId: fx.org,
        key: "MAIN",
        name: "Main",
        leadId: fx.writer,
        createdByUserId: fx.writer,
        defaultStateId: fx.state.todo,
      },
      {
        id: fx.projects.nodup,
        organisationId: fx.org,
        key: "NODUP",
        name: "Without duplicate state",
        leadId: fx.writer,
        createdByUserId: fx.writer,
        defaultStateId: fx.state.nodupTodo,
      },
      {
        id: fx.projects.foreign,
        organisationId: fx.foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: fx.foreignWriter,
        createdByUserId: fx.foreignWriter,
        defaultStateId: fx.state.foreignTodo,
      },
    ]);
    const stateRows = [
      {
        id: fx.state.todo,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Todo",
        type: "unstarted" as const,
        position: 1,
        isDefault: true,
      },
      {
        id: fx.state.started,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Started",
        type: "started" as const,
        position: 2,
        isDefault: false,
      },
      {
        id: fx.state.lateDuplicate,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Late duplicate",
        type: "duplicate" as const,
        position: 6,
        isDefault: false,
      },
      {
        id: fx.state.duplicate,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Duplicate",
        type: "duplicate" as const,
        position: 3,
        isDefault: false,
      },
      {
        id: fx.state.nodupTodo,
        organisationId: fx.org,
        projectId: fx.projects.nodup,
        name: "Todo",
        type: "unstarted" as const,
        position: 1,
        isDefault: true,
      },
      {
        id: fx.state.foreignTodo,
        organisationId: fx.foreignOrg,
        projectId: fx.projects.foreign,
        name: "Todo",
        type: "unstarted" as const,
        position: 1,
        isDefault: true,
      },
    ];
    yield* db
      .insert(sqlite.states)
      .values(
        stateRows.map(({ name, ...row }) => ({ ...row, ...workflowStateNameValues({ name }) })),
      );
    for (const name of names) {
      const row = layout[name];
      const foreign = row.project === "foreign";
      yield* db.insert(sqlite.issues).values({
        id: fx.issue[name].id,
        organisationId: foreign ? fx.foreignOrg : fx.org,
        projectId: fx.projects[row.project],
        number: Number(row.identifier.split("-")[1]),
        identifier: row.identifier,
        type: row.type ?? "issue",
        ...issueTextValues({ title: name, summary: "Relation writes fixture" }),
        stateId: fx.state[row.state],
        createdById: foreign ? fx.foreignWriter : fx.writer,
        archivedAt: row.archived ? new Date("2026-11-01T00:00:00.000Z") : null,
        archivedById: row.archived ? fx.writer : null,
      });
    }
    return fx;
  });
}

function seedPostgres(db: (typeof Database)["Service"]): Effect.Effect<Fixture, unknown> {
  return Effect.gen(function* () {
    const fx = plan();
    yield* db.insert(postgres.organisations).values([
      { id: fx.org, provider: "dev", externalId: `relation-writes-${fx.org}` },
      { id: fx.foreignOrg, provider: "dev", externalId: `relation-writes-${fx.foreignOrg}` },
    ]);
    yield* db.insert(postgres.users).values([
      {
        id: fx.writer,
        organisationId: fx.org,
        subject: `${fx.writer}@example.com`,
        displayName: "Relation Writer",
      },
      {
        id: fx.foreignWriter,
        organisationId: fx.foreignOrg,
        subject: `${fx.foreignWriter}@example.com`,
        displayName: "Foreign Writer",
      },
    ]);
    yield* db.insert(postgres.projects).values([
      {
        id: fx.projects.main,
        organisationId: fx.org,
        key: "MAIN",
        name: "Main",
        leadId: fx.writer,
        createdByUserId: fx.writer,
        defaultStateId: fx.state.todo,
      },
      {
        id: fx.projects.nodup,
        organisationId: fx.org,
        key: "NODUP",
        name: "Without duplicate state",
        leadId: fx.writer,
        createdByUserId: fx.writer,
        defaultStateId: fx.state.nodupTodo,
      },
      {
        id: fx.projects.foreign,
        organisationId: fx.foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: fx.foreignWriter,
        createdByUserId: fx.foreignWriter,
        defaultStateId: fx.state.foreignTodo,
      },
    ]);
    const stateRows = [
      {
        id: fx.state.todo,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Todo",
        type: "unstarted" as const,
        position: 1,
        isDefault: true,
      },
      {
        id: fx.state.started,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Started",
        type: "started" as const,
        position: 2,
        isDefault: false,
      },
      {
        id: fx.state.lateDuplicate,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Late duplicate",
        type: "duplicate" as const,
        position: 6,
        isDefault: false,
      },
      {
        id: fx.state.duplicate,
        organisationId: fx.org,
        projectId: fx.projects.main,
        name: "Duplicate",
        type: "duplicate" as const,
        position: 3,
        isDefault: false,
      },
      {
        id: fx.state.nodupTodo,
        organisationId: fx.org,
        projectId: fx.projects.nodup,
        name: "Todo",
        type: "unstarted" as const,
        position: 1,
        isDefault: true,
      },
      {
        id: fx.state.foreignTodo,
        organisationId: fx.foreignOrg,
        projectId: fx.projects.foreign,
        name: "Todo",
        type: "unstarted" as const,
        position: 1,
        isDefault: true,
      },
    ];
    yield* db.insert(postgres.states).values(stateRows);
    for (const name of names) {
      const row = layout[name];
      const foreign = row.project === "foreign";
      yield* db.insert(postgres.issues).values({
        id: fx.issue[name].id,
        organisationId: foreign ? fx.foreignOrg : fx.org,
        projectId: fx.projects[row.project],
        number: Number(row.identifier.split("-")[1]),
        identifier: row.identifier,
        type: row.type ?? "issue",
        title: name,
        summary: "Relation writes fixture",
        stateId: fx.state[row.state],
        createdById: foreign ? fx.foreignWriter : fx.writer,
        archivedAt: row.archived ? new Date("2026-11-01T00:00:00.000Z") : null,
        archivedById: row.archived ? fx.writer : null,
      });
    }
    return fx;
  });
}

function sqliteBackend(db: SqliteDatabase): Backend {
  return {
    seed: seedSqlite(db),
    mutate: (organisationId, use) =>
      db.transaction((tx) => use(issueRelationWritesSqlite(tx, organisationId))),
    link: (organisationId, kind, sourceId, targetId) =>
      db
        .insert(sqlite.issueRelations)
        .values({ organisationId, kind, sourceId, targetId })
        .pipe(Effect.asVoid),
    write: (organisationId, reference, change) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          const issue = yield* lookupIssueSqlite(tx, organisationId, reference);
          if (!issue) return yield* Effect.die(new Error(`Missing issue ${reference}.`));
          const [member] = yield* tx
            .select()
            .from(sqlite.users)
            .where(eq(sqlite.users.id, issue.createdById));
          if (!member) return yield* Effect.die("Expected the seeded member.");
          return yield* replaceIssueRelationsWith(
            issueRelationWritesSqlite(tx, organisationId),
            member,
            issue,
            change.add,
            change.remove,
            change.duplicateOf,
          );
        }),
      ),
    edges: (organisationId) =>
      db
        .select()
        .from(sqlite.issueRelations)
        .where(eq(sqlite.issueRelations.organisationId, organisationId))
        .pipe(
          Effect.map((rows) =>
            rows.map(({ kind, sourceId, targetId }) => ({ kind, sourceId, targetId })),
          ),
        ),
    issue: (organisationId, reference) =>
      lookupIssueSqlite(db, organisationId, reference).pipe(
        Effect.map((row) =>
          row ? { id: row.id, stateId: row.stateId, version: row.version } : undefined,
        ),
      ),
    records: (organisationId) =>
      Effect.all({
        audits: db
          .select()
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, organisationId))
          .pipe(Effect.map((rows) => rows.length)),
        activities: db
          .select()
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.organisationId, organisationId))
          .pipe(Effect.map((rows) => rows.length)),
      }),
  };
}

function postgresBackend(db: (typeof Database)["Service"]): Backend {
  return {
    seed: seedPostgres(db),
    mutate: (organisationId, use) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockIssues(tx, { organisationId });
          yield* use(issueRelationWritesPostgres(tx, organisationId));
        }),
      ),
    link: (organisationId, kind, sourceId, targetId) =>
      db
        .insert(postgres.issueRelations)
        .values({ organisationId, kind, sourceId, targetId })
        .pipe(Effect.asVoid),
    write: (organisationId, reference, change) =>
      db.transaction((tx) =>
        Effect.gen(function* () {
          yield* lockIssues(tx, { organisationId });
          const issue = yield* lookupIssuePostgres(tx, organisationId, reference);
          if (!issue) return yield* Effect.die(new Error(`Missing issue ${reference}.`));
          const [member] = yield* tx
            .select()
            .from(postgres.users)
            .where(eq(postgres.users.id, issue.createdById));
          if (!member) return yield* Effect.die("Expected the seeded member.");
          return yield* replaceIssueRelationsWith(
            issueRelationWritesPostgres(tx, organisationId),
            member,
            issue,
            change.add,
            change.remove,
            change.duplicateOf,
          );
        }),
      ),
    edges: (organisationId) =>
      db
        .select()
        .from(postgres.issueRelations)
        .where(eq(postgres.issueRelations.organisationId, organisationId))
        .pipe(
          Effect.map((rows) =>
            rows.map(({ kind, sourceId, targetId }) => ({ kind, sourceId, targetId })),
          ),
        ),
    issue: (organisationId, reference) =>
      lookupIssuePostgres(db, organisationId, reference).pipe(
        Effect.map((row) =>
          row ? { id: row.id, stateId: row.stateId, version: row.version } : undefined,
        ),
      ),
    records: (organisationId) =>
      Effect.all({
        audits: db
          .select()
          .from(postgres.auditLogs)
          .where(eq(postgres.auditLogs.organisationId, organisationId))
          .pipe(Effect.map((rows) => rows.length)),
        activities: db
          .select()
          .from(postgres.issueActivity)
          .where(eq(postgres.issueActivity.organisationId, organisationId))
          .pipe(Effect.map((rows) => rows.length)),
      }),
  };
}

function withSqliteBackend(use: (backend: Backend) => Effect.Effect<void, unknown>): Promise<void> {
  return withSqlite((db) => use(sqliteBackend(db)));
}

async function withPostgresBackend(use: (backend: Backend) => Effect.Effect<void, unknown>) {
  const fixture = await isolatedDatabase("issue_relation_writes");
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database;
          return yield* use(postgresBackend(db));
        }).pipe(Effect.provide(databaseLayer(fixture.url))),
      ),
    );
  } finally {
    await fixture.drop();
  }
}

const engines: readonly Engine[] = [
  { name: "SQLite", skip: false, run: withSqliteBackend },
  { name: "PostgreSQL", skip: !testDatabase, run: withPostgresBackend },
];

const reference = (fx: Fixture, name: Name) => fx.issue[name].identifier;
const nameOf = (fx: Fixture, issueId: string) =>
  names.find((name) => fx.issue[name].id === issueId) ?? issueId;
const shape = (fx: Fixture, edges: readonly Edge[]) =>
  edges
    .map(
      ({ kind, sourceId, targetId }) => `${kind} ${nameOf(fx, sourceId)}>${nameOf(fx, targetId)}`,
    )
    .sort();
const related = (fx: Fixture, left: Name, right: Name) => {
  const [lower, higher] = fx.issue[left].id < fx.issue[right].id ? [left, right] : [right, left];
  return `relatedTo ${lower}>${higher}`;
};

function refusal(error: unknown, status: number, detail: string) {
  expect(error).toMatchObject({ status, detail });
}

for (const engine of engines)
  describe.skipIf(engine.skip)(`issue relation writes on ${engine.name}`, () => {
    const scenario = (
      title: string,
      body: (backend: Backend, fx: Fixture) => Effect.Effect<void, unknown>,
    ) =>
      test(
        title,
        () => engine.run((backend) => Effect.flatMap(backend.seed, (fx) => body(backend, fx))),
        60000,
      );

    scenario(
      "mutates only the exact tenant, kind and direction with mixed-case UUIDs",
      (backend, fx) =>
        Effect.gen(function* () {
          const edge: Edge = {
            kind: "blocks",
            sourceId: fx.issue.A.id.toUpperCase(),
            targetId: fx.issue.B.id.toUpperCase(),
          };
          yield* backend.mutate(fx.org.toUpperCase(), (store) =>
            Effect.gen(function* () {
              yield* store.addEdge(edge);
              yield* store.addEdge(edge);
              yield* store.addEdge({ ...edge, sourceId: edge.targetId, targetId: edge.sourceId });
              yield* store.addDuplicateEdge(edge.sourceId, edge.targetId);
            }),
          );
          yield* backend.mutate(fx.foreignOrg, (store) => store.deleteEdge(edge));
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual([
            "blocks A>B",
            "blocks B>A",
            "duplicateOf A>B",
          ]);
          yield* backend.mutate(fx.org.toUpperCase(), (store) => store.deleteEdge(edge));
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual([
            "blocks B>A",
            "duplicateOf A>B",
          ]);
          yield* backend.mutate(fx.foreignOrg, (store) =>
            store.deleteDuplicateEdges(edge.sourceId),
          );
          yield* backend.mutate(fx.org, (store) => store.deleteDuplicateEdges(edge.targetId));
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual([
            "blocks B>A",
            "duplicateOf A>B",
          ]);
          yield* backend.mutate(fx.org.toUpperCase(), (store) =>
            store.deleteDuplicateEdges(edge.sourceId),
          );
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual(["blocks B>A"]);
        }),
    );

    scenario("keeps duplicate insertion strict and rolls back preceding mutations", (backend, fx) =>
      Effect.gen(function* () {
        yield* backend.link(fx.org, "duplicateOf", fx.issue.A.id, fx.issue.B.id);
        const result = yield* Effect.result(
          backend.mutate(fx.org.toUpperCase(), (store) =>
            Effect.gen(function* () {
              yield* store.addEdge({
                kind: "blocks",
                sourceId: fx.issue.B.id,
                targetId: fx.issue.C.id,
              });
              yield* store.addDuplicateEdge(
                fx.issue.A.id.toUpperCase(),
                fx.issue.B.id.toUpperCase(),
              );
            }),
          ),
        );
        expect(result._tag).toBe("Failure");
        expect(shape(fx, yield* backend.edges(fx.org))).toEqual(["duplicateOf A>B"]);
      }),
    );

    scenario(
      "preserves distinct-issue and tenant foreign-key constraints in edge inserts",
      (backend, fx) =>
        Effect.gen(function* () {
          for (const targetId of [fx.issue.A.id, fx.issue.FOREIGN.id]) {
            const edge: Edge = { kind: "blocks", sourceId: fx.issue.A.id, targetId };
            expect(
              (yield* Effect.result(backend.mutate(fx.org, (store) => store.addEdge(edge))))._tag,
            ).toBe("Failure");
            expect(
              (yield* Effect.result(
                backend.mutate(fx.org, (store) =>
                  store.addDuplicateEdge(edge.sourceId, edge.targetId),
                ),
              ))._tag,
            ).toBe("Failure");
          }
          expect(yield* backend.edges(fx.org)).toEqual([]);
        }),
    );

    scenario(
      "stores blocks and blockedBy in their direction and leaves versions and records alone",
      (backend, fx) =>
        Effect.gen(function* () {
          const before = yield* backend.records(fx.org);
          const issueBefore = yield* backend.issue(fx.org, reference(fx, "A"));
          yield* backend.write(fx.org, reference(fx, "A"), {
            add: { blocks: [reference(fx, "B")], blockedBy: [reference(fx, "C")] },
          });
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual(["blocks A>B", "blocks C>A"]);
          const issueAfter = yield* backend.issue(fx.org, reference(fx, "A"));
          expect(issueAfter?.version).toBe(issueBefore?.version);
          expect(issueAfter?.stateId).toBe(fx.state.todo);
          expect(yield* backend.records(fx.org)).toEqual(before);
        }),
    );

    scenario(
      "keeps a related pair in one row oriented by the lower ID, however it is spelled",
      (backend, fx) =>
        Effect.gen(function* () {
          yield* backend.write(fx.org, reference(fx, "A"), {
            add: { relatedTo: [reference(fx, "B")] },
          });
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual([related(fx, "A", "B")]);
          yield* backend.write(fx.org, reference(fx, "B"), {
            add: { relatedTo: [reference(fx, "A")] },
          });
          yield* backend.write(fx.org, reference(fx, "A"), { add: { relatedTo: [fx.issue.B.id] } });
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual([related(fx, "A", "B")]);
          yield* backend.write(fx.org, reference(fx, "A"), {
            add: { blocks: [reference(fx, "B"), fx.issue.B.id] },
          });
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual(
            [related(fx, "A", "B"), "blocks A>B"].sort(),
          );
        }),
    );

    scenario(
      "removes links in their stored direction, idempotently, including links to archived issues",
      (backend, fx) =>
        Effect.gen(function* () {
          yield* backend.write(fx.org, reference(fx, "A"), {
            add: { blocks: [reference(fx, "B")], relatedTo: [reference(fx, "C")] },
          });
          yield* backend.link(fx.org, "blocks", fx.issue.ARCHIVED.id, fx.issue.A.id);
          yield* backend.write(fx.org, reference(fx, "A"), {
            remove: { blockedBy: [reference(fx, "ARCHIVED")], blocks: [reference(fx, "B")] },
          });
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual([related(fx, "A", "C")]);
          yield* backend.write(fx.org, reference(fx, "A"), {
            remove: { blocks: [reference(fx, "B")] },
          });
          expect(shape(fx, yield* backend.edges(fx.org))).toEqual([related(fx, "A", "C")]);
          yield* backend.write(fx.org, reference(fx, "C"), {
            remove: { relatedTo: [reference(fx, "A")] },
          });
          expect(yield* backend.edges(fx.org)).toEqual([]);
          yield* backend.link(fx.org, "duplicateOf", fx.issue.A.id, fx.issue.ARCHIVED.id);
          yield* backend.write(fx.org, reference(fx, "A"), { duplicateOf: null });
          expect(yield* backend.edges(fx.org)).toEqual([]);
        }),
    );

    scenario(
      "refuses self, archived, foreign and unknown references and stores nothing",
      (backend, fx) =>
        Effect.gen(function* () {
          const selfLink = yield* Effect.flip(
            backend.write(fx.org, reference(fx, "A"), { add: { blocks: [reference(fx, "A")] } }),
          );
          refusal(selfLink, 400, "Relate this issue to a different active issue.");
          const selfRemoval = yield* Effect.flip(
            backend.write(fx.org, reference(fx, "A"), { remove: { blocks: [fx.issue.A.id] } }),
          );
          refusal(selfRemoval, 400, "Relate this issue to a different active issue.");
          const archived = yield* Effect.flip(
            backend.write(fx.org, reference(fx, "A"), {
              add: { relatedTo: [reference(fx, "ARCHIVED")] },
            }),
          );
          refusal(archived, 400, "Relate this issue to a different active issue.");
          const foreign = yield* Effect.flip(
            backend.write(fx.org, reference(fx, "A"), {
              add: { blocks: [reference(fx, "FOREIGN")] },
            }),
          );
          refusal(foreign, 404, "Issue not found.");
          const foreignID = yield* Effect.flip(
            backend.write(fx.org, reference(fx, "A"), {
              add: { blockedBy: [fx.issue.FOREIGN.id] },
            }),
          );
          refusal(foreignID, 404, "Issue not found.");
          const unknown = yield* Effect.flip(
            backend.write(fx.org, reference(fx, "A"), { add: { blocks: [id()] } }),
          );
          refusal(unknown, 404, "Issue not found.");
          expect(yield* backend.edges(fx.org)).toEqual([]);
        }),
    );

    scenario("removes and re-adds one link in a single change, removals first", (backend, fx) =>
      Effect.gen(function* () {
        yield* backend.write(fx.org, reference(fx, "A"), {
          add: { blocks: [reference(fx, "B")], relatedTo: [reference(fx, "C")] },
        });
        yield* backend.write(fx.org, reference(fx, "A"), {
          remove: { blocks: [reference(fx, "B")], relatedTo: [reference(fx, "C")] },
          add: { blocks: [reference(fx, "B")], relatedTo: [fx.issue.C.id] },
        });
        expect(shape(fx, yield* backend.edges(fx.org))).toEqual(
          ["blocks A>B", related(fx, "A", "C")].sort(),
        );
      }),
    );

    scenario("points a duplicate at one target and replaces the earlier link", (backend, fx) =>
      Effect.gen(function* () {
        yield* backend.write(fx.org, reference(fx, "A"), { duplicateOf: reference(fx, "B") });
        expect(shape(fx, yield* backend.edges(fx.org))).toEqual(["duplicateOf A>B"]);
        expect((yield* backend.issue(fx.org, reference(fx, "A")))?.stateId).toBe(
          fx.state.duplicate,
        );
        yield* backend.write(fx.org, reference(fx, "A"), { duplicateOf: fx.issue.C.id });
        expect(shape(fx, yield* backend.edges(fx.org))).toEqual(["duplicateOf A>C"]);
        expect((yield* backend.issue(fx.org, reference(fx, "A")))?.stateId).toBe(
          fx.state.duplicate,
        );
      }),
    );

    scenario("restores the project default state when a duplicate link is removed", (backend, fx) =>
      Effect.gen(function* () {
        yield* backend.write(fx.org, reference(fx, "STARTED"), { duplicateOf: null });
        expect((yield* backend.issue(fx.org, reference(fx, "STARTED")))?.stateId).toBe(
          fx.state.started,
        );
        yield* backend.write(fx.org, reference(fx, "STARTED"), { duplicateOf: reference(fx, "B") });
        expect((yield* backend.issue(fx.org, reference(fx, "STARTED")))?.stateId).toBe(
          fx.state.duplicate,
        );
        yield* backend.write(fx.org, reference(fx, "STARTED"), { duplicateOf: null });
        expect(yield* backend.edges(fx.org)).toEqual([]);
        expect((yield* backend.issue(fx.org, reference(fx, "STARTED")))?.stateId).toBe(
          fx.state.todo,
        );
      }),
    );

    scenario(
      "refuses duplicate targets that are the issue, archived, a tracker or foreign",
      (backend, fx) =>
        Effect.gen(function* () {
          const detail = "Select a different active issue as the duplicate target.";
          refusal(
            yield* Effect.flip(
              backend.write(fx.org, reference(fx, "A"), { duplicateOf: reference(fx, "A") }),
            ),
            400,
            detail,
          );
          refusal(
            yield* Effect.flip(
              backend.write(fx.org, reference(fx, "A"), { duplicateOf: reference(fx, "ARCHIVED") }),
            ),
            400,
            detail,
          );
          refusal(
            yield* Effect.flip(
              backend.write(fx.org, reference(fx, "TRACKER"), { duplicateOf: reference(fx, "B") }),
            ),
            400,
            detail,
          );
          refusal(
            yield* Effect.flip(
              backend.write(fx.org, reference(fx, "A"), { duplicateOf: reference(fx, "FOREIGN") }),
            ),
            404,
            "Issue not found.",
          );
          expect(yield* backend.edges(fx.org)).toEqual([]);
          expect((yield* backend.issue(fx.org, reference(fx, "A")))?.stateId).toBe(fx.state.todo);
        }),
    );

    scenario("rejects a duplicate cycle and keeps the existing chain", (backend, fx) =>
      Effect.gen(function* () {
        yield* backend.write(fx.org, reference(fx, "A"), { duplicateOf: reference(fx, "B") });
        yield* backend.write(fx.org, reference(fx, "B"), { duplicateOf: reference(fx, "C") });
        const cycle = "The duplicate link would create a cycle.";
        refusal(
          yield* Effect.flip(
            backend.write(fx.org, reference(fx, "C"), { duplicateOf: reference(fx, "A") }),
          ),
          409,
          cycle,
        );
        refusal(
          yield* Effect.flip(
            backend.write(fx.org, reference(fx, "C"), { duplicateOf: reference(fx, "B") }),
          ),
          409,
          cycle,
        );
        expect(shape(fx, yield* backend.edges(fx.org))).toEqual([
          "duplicateOf A>B",
          "duplicateOf B>C",
        ]);
        expect((yield* backend.issue(fx.org, reference(fx, "C")))?.stateId).toBe(fx.state.todo);
      }),
    );

    scenario("rolls back every earlier write of a refused change", (backend, fx) =>
      Effect.gen(function* () {
        refusal(
          yield* Effect.flip(
            backend.write(fx.org, reference(fx, "A"), {
              add: { blocks: [reference(fx, "B")] },
              duplicateOf: reference(fx, "ARCHIVED"),
            }),
          ),
          400,
          "Select a different active issue as the duplicate target.",
        );
        refusal(
          yield* Effect.flip(
            backend.write(fx.org, reference(fx, "NODUP_ONE"), {
              add: { blocks: [reference(fx, "NODUP_TWO")] },
              duplicateOf: reference(fx, "NODUP_TWO"),
            }),
          ),
          409,
          "The project needs a duplicate state.",
        );
        yield* backend.write(fx.org, reference(fx, "A"), { duplicateOf: reference(fx, "C") });
        refusal(
          yield* Effect.flip(
            backend.write(fx.org, reference(fx, "C"), {
              add: { relatedTo: [reference(fx, "B")] },
              duplicateOf: reference(fx, "A"),
            }),
          ),
          409,
          "The duplicate link would create a cycle.",
        );
        expect(shape(fx, yield* backend.edges(fx.org))).toEqual(["duplicateOf A>C"]);
        expect((yield* backend.issue(fx.org, reference(fx, "A")))?.stateId).toBe(
          fx.state.duplicate,
        );
        expect((yield* backend.issue(fx.org, reference(fx, "NODUP_ONE")))?.stateId).toBe(
          fx.state.nodupTodo,
        );
      }),
    );

    scenario("leaves issue versions, audit and activity records to the caller", (backend, fx) =>
      Effect.gen(function* () {
        const before = yield* backend.records(fx.org);
        const version = (yield* backend.issue(fx.org, reference(fx, "A")))?.version;
        yield* backend.write(fx.org, reference(fx, "A"), {
          add: { blocks: [reference(fx, "B")] },
          duplicateOf: reference(fx, "C"),
        });
        yield* backend.write(fx.org, reference(fx, "A"), { duplicateOf: null });
        expect((yield* backend.issue(fx.org, reference(fx, "A")))?.version).toBe(version);
        expect(yield* backend.records(fx.org)).toEqual(before);
      }),
    );
  });
