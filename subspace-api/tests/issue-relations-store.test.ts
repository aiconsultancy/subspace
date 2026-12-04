import { describe, expect, test } from "bun:test";
import { eq, ne, type SQL } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { Database, databaseLayer } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import type {
  LinkedRelationQuery,
  LinkedRelationRow,
} from "../src/stores/issue-relations/selection";
import { selectLinkedRelationsPostgres } from "../src/stores/issue-relations/postgres";
import { selectLinkedRelationsSqlite } from "../src/stores/issue-relations/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

type Seed = {
  readonly org: string;
  readonly otherOrg: string;
  readonly target: string;
  readonly withoutRelations: string;
  readonly otherTarget: string;
  readonly otherLinked: string;
  readonly ids: {
    readonly blockedBy: string;
    readonly blocks: string;
    readonly blocksTen: string;
    readonly blocksTwo: string;
    readonly duplicateOf: string;
    readonly duplicatedBy: string;
    readonly relatedTo: string;
  };
};

type Backend = {
  readonly except: (issueId: string) => SQL;
  readonly list: (
    query: LinkedRelationQuery,
  ) => Effect.Effect<readonly LinkedRelationRow[], unknown>;
  readonly removeIssue: (issueId: string) => Effect.Effect<void, unknown>;
};

const id = () => crypto.randomUUID();

async function withPostgres<A, E>(use: (db: PgDb) => Effect.Effect<A, E, Scope.Scope>): Promise<A> {
  const fixture = await isolatedDatabase("issue_relations");
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* Database;
          return yield* use(db);
        }).pipe(Effect.provide(databaseLayer(fixture.url))),
      ),
    );
  } finally {
    await fixture.drop();
  }
}

function seedSqliteProject(db: SqliteDatabase, organisationId: string, leadId: string) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(sqlite.projects).values({
      id: projectId,
      organisationId,
      key: "REL",
      name: "Relations",
      leadId,
      createdByUserId: leadId,
      defaultStateId: stateId,
    });
    yield* db.insert(sqlite.states).values({
      id: stateId,
      organisationId,
      projectId,
      ...workflowStateNameValues({ name: "Todo" }),
      type: "unstarted",
      position: 1,
      isDefault: true,
    });
    return { id: projectId, stateId };
  });
}

function seedSqliteIssue(
  db: SqliteDatabase,
  organisationId: string,
  project: { readonly id: string; readonly stateId: string },
  createdById: string,
  identifier: string,
  number: number,
) {
  const issueId = id();
  return Effect.gen(function* () {
    yield* db.insert(sqlite.issues).values({
      id: issueId,
      organisationId,
      projectId: project.id,
      number,
      identifier,
      ...issueTextValues({ title: identifier, summary: "Relation fixture" }),
      stateId: project.stateId,
      createdById,
    });
    return issueId;
  });
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `relations-${org}` },
      { id: otherOrg, provider: "dev", externalId: `relations-${otherOrg}` },
    ]);
    const member = id();
    const otherMember = id();
    yield* db.insert(sqlite.users).values([
      {
        id: member,
        organisationId: org,
        subject: `${member}@example.com`,
        displayName: "Relation Member",
      },
      {
        id: otherMember,
        organisationId: otherOrg,
        subject: `${otherMember}@example.com`,
        displayName: "Other Relation Member",
      },
    ]);
    const project = yield* seedSqliteProject(db, org, member);
    const otherProject = yield* seedSqliteProject(db, otherOrg, otherMember);
    const target = yield* seedSqliteIssue(db, org, project, member, "AAA-1", 1);
    const withoutRelations = yield* seedSqliteIssue(db, org, project, member, "WWW-1", 2);
    const blockedBy = yield* seedSqliteIssue(db, org, project, member, "CCC-1", 3);
    const blocks = yield* seedSqliteIssue(db, org, project, member, "BBB-1", 4);
    const blocksTen = yield* seedSqliteIssue(db, org, project, member, "BBB-10", 5);
    const blocksTwo = yield* seedSqliteIssue(db, org, project, member, "BBB-2", 6);
    const duplicateOf = yield* seedSqliteIssue(db, org, project, member, "FFF-1", 7);
    const duplicatedBy = yield* seedSqliteIssue(db, org, project, member, "EEE-1", 8);
    const relatedTo = yield* seedSqliteIssue(db, org, project, member, "DDD-1", 9);
    const otherTarget = yield* seedSqliteIssue(db, otherOrg, otherProject, otherMember, "ZZZ-1", 1);
    const otherLinked = yield* seedSqliteIssue(db, otherOrg, otherProject, otherMember, "ZZZ-2", 2);
    yield* db.insert(sqlite.issueRelations).values([
      { organisationId: org, sourceId: target, targetId: blocks, kind: "blocks" },
      { organisationId: org, sourceId: target, targetId: blocksTen, kind: "blocks" },
      { organisationId: org, sourceId: target, targetId: blocksTwo, kind: "blocks" },
      { organisationId: org, sourceId: target, targetId: duplicateOf, kind: "duplicateOf" },
      { organisationId: org, sourceId: target, targetId: relatedTo, kind: "relatedTo" },
      { organisationId: org, sourceId: blockedBy, targetId: target, kind: "blocks" },
      { organisationId: org, sourceId: duplicatedBy, targetId: target, kind: "duplicateOf" },
      {
        organisationId: otherOrg,
        sourceId: otherTarget,
        targetId: otherLinked,
        kind: "blocks",
      },
    ]);
    return {
      org,
      otherOrg,
      target,
      withoutRelations,
      otherTarget,
      otherLinked,
      ids: { blockedBy, blocks, blocksTen, blocksTwo, duplicateOf, duplicatedBy, relatedTo },
    } satisfies Seed;
  });
}

function seedPostgresProject(db: PgDb, organisationId: string, leadId: string) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(postgres.projects).values({
      id: projectId,
      organisationId,
      key: "REL",
      name: "Relations",
      leadId,
      createdByUserId: leadId,
      defaultStateId: stateId,
    });
    yield* db.insert(postgres.states).values({
      id: stateId,
      organisationId,
      projectId,
      name: "Todo",
      type: "unstarted",
      position: 1,
      isDefault: true,
    });
    return { id: projectId, stateId };
  });
}

function seedPostgresIssue(
  db: PgDb,
  organisationId: string,
  project: { readonly id: string; readonly stateId: string },
  createdById: string,
  identifier: string,
  number: number,
) {
  const issueId = id();
  return Effect.gen(function* () {
    yield* db.insert(postgres.issues).values({
      id: issueId,
      organisationId,
      projectId: project.id,
      number,
      identifier,
      title: identifier,
      summary: "Relation fixture",
      stateId: project.stateId,
      createdById,
    });
    return issueId;
  });
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `relations-${org}` },
      { id: otherOrg, provider: "dev", externalId: `relations-${otherOrg}` },
    ]);
    const member = id();
    const otherMember = id();
    yield* db.insert(postgres.users).values([
      {
        id: member,
        organisationId: org,
        subject: `${member}@example.com`,
        displayName: "Relation Member",
      },
      {
        id: otherMember,
        organisationId: otherOrg,
        subject: `${otherMember}@example.com`,
        displayName: "Other Relation Member",
      },
    ]);
    const project = yield* seedPostgresProject(db, org, member);
    const otherProject = yield* seedPostgresProject(db, otherOrg, otherMember);
    const target = yield* seedPostgresIssue(db, org, project, member, "AAA-1", 1);
    const withoutRelations = yield* seedPostgresIssue(db, org, project, member, "WWW-1", 2);
    const blockedBy = yield* seedPostgresIssue(db, org, project, member, "CCC-1", 3);
    const blocks = yield* seedPostgresIssue(db, org, project, member, "BBB-1", 4);
    const blocksTen = yield* seedPostgresIssue(db, org, project, member, "BBB-10", 5);
    const blocksTwo = yield* seedPostgresIssue(db, org, project, member, "BBB-2", 6);
    const duplicateOf = yield* seedPostgresIssue(db, org, project, member, "FFF-1", 7);
    const duplicatedBy = yield* seedPostgresIssue(db, org, project, member, "EEE-1", 8);
    const relatedTo = yield* seedPostgresIssue(db, org, project, member, "DDD-1", 9);
    const otherTarget = yield* seedPostgresIssue(
      db,
      otherOrg,
      otherProject,
      otherMember,
      "ZZZ-1",
      1,
    );
    const otherLinked = yield* seedPostgresIssue(
      db,
      otherOrg,
      otherProject,
      otherMember,
      "ZZZ-2",
      2,
    );
    yield* db.insert(postgres.issueRelations).values([
      { organisationId: org, sourceId: target, targetId: blocks, kind: "blocks" },
      { organisationId: org, sourceId: target, targetId: blocksTen, kind: "blocks" },
      { organisationId: org, sourceId: target, targetId: blocksTwo, kind: "blocks" },
      { organisationId: org, sourceId: target, targetId: duplicateOf, kind: "duplicateOf" },
      { organisationId: org, sourceId: target, targetId: relatedTo, kind: "relatedTo" },
      { organisationId: org, sourceId: blockedBy, targetId: target, kind: "blocks" },
      { organisationId: org, sourceId: duplicatedBy, targetId: target, kind: "duplicateOf" },
      {
        organisationId: otherOrg,
        sourceId: otherTarget,
        targetId: otherLinked,
        kind: "blocks",
      },
    ]);
    return {
      org,
      otherOrg,
      target,
      withoutRelations,
      otherTarget,
      otherLinked,
      ids: { blockedBy, blocks, blocksTen, blocksTwo, duplicateOf, duplicatedBy, relatedTo },
    } satisfies Seed;
  });
}

const key = (kind: string, identifier: string, issueId: string) =>
  `${kind}:${identifier}:${issueId}`;

const expected = (seed: Seed): LinkedRelationRow[] => [
  {
    id: seed.ids.blockedBy,
    kind: "blockedBy",
    key: key("blockedBy", "CCC-1", seed.ids.blockedBy),
  },
  {
    id: seed.ids.blocksTen,
    kind: "blocks",
    key: key("blocks", "BBB-10", seed.ids.blocksTen),
  },
  { id: seed.ids.blocks, kind: "blocks", key: key("blocks", "BBB-1", seed.ids.blocks) },
  {
    id: seed.ids.blocksTwo,
    kind: "blocks",
    key: key("blocks", "BBB-2", seed.ids.blocksTwo),
  },
  {
    id: seed.ids.duplicateOf,
    kind: "duplicateOf",
    key: key("duplicateOf", "FFF-1", seed.ids.duplicateOf),
  },
  {
    id: seed.ids.duplicatedBy,
    kind: "duplicatedBy",
    key: key("duplicatedBy", "EEE-1", seed.ids.duplicatedBy),
  },
  {
    id: seed.ids.relatedTo,
    kind: "relatedTo",
    key: key("relatedTo", "DDD-1", seed.ids.relatedTo),
  },
];

function scenario(backend: Backend, seed: Seed) {
  return Effect.gen(function* () {
    const all = yield* backend.list({
      organisationId: seed.org,
      issueId: seed.target,
      limit: 20,
    });
    expect(all).toEqual(expected(seed));

    const visible = yield* backend.list({
      organisationId: seed.org,
      issueId: seed.target,
      visible: backend.except(seed.ids.blocksTen),
      anchor: all[0]!.key,
      limit: 2,
    });
    expect(visible).toEqual(expected(seed).slice(2, 4));

    const none = yield* backend.list({
      organisationId: seed.org,
      issueId: seed.withoutRelations,
      limit: 20,
    });
    expect(none).toEqual([]);

    // A caller asks for one more than the page size, then continues from the last delivered key.
    const first = yield* backend.list({
      organisationId: seed.org,
      issueId: seed.target,
      limit: 4,
    });
    expect(first).toEqual(expected(seed).slice(0, 4));

    const page = first.slice(0, 3);
    const anchor = page[2]!.key;
    yield* backend.removeIssue(seed.ids.blocks);
    const next = yield* backend.list({
      organisationId: seed.org,
      issueId: seed.target,
      anchor,
      limit: 4,
    });
    expect(next).toEqual(expected(seed).slice(3));
    expect(next.map(({ id: linkedId }) => linkedId)).not.toContain(seed.ids.blocks);

    const other = yield* backend.list({
      organisationId: seed.otherOrg,
      issueId: seed.otherTarget,
      limit: 20,
    });
    expect(other).toEqual([
      {
        id: seed.otherLinked,
        kind: "blocks",
        key: key("blocks", "ZZZ-2", seed.otherLinked),
      },
    ]);

    const wrongOrganisation = yield* backend.list({
      organisationId: seed.otherOrg,
      issueId: seed.target,
      limit: 20,
    });
    expect(wrongOrganisation).toEqual([]);
  });
}

describe("SQLite issue relation selection", () => {
  test("returns directed kinds in bytewise key order with live continuation", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const seed = yield* seedSqlite(db);
        const backend: Backend = {
          except: (issueId) => ne(sqlite.issues.id, issueId),
          list: (query) => db.transaction((tx) => selectLinkedRelationsSqlite(tx, query)),
          removeIssue: (issueId) =>
            db.delete(sqlite.issues).where(eq(sqlite.issues.id, issueId)).pipe(Effect.asVoid),
        };
        yield* scenario(backend, seed);
      }),
    );
  }, 20000);
});

describe.skipIf(!testDatabase)("PostgreSQL issue relation selection", () => {
  test("returns directed kinds in bytewise key order with live continuation", async () => {
    await withPostgres((db) =>
      Effect.gen(function* () {
        const seed = yield* seedPostgres(db);
        const backend: Backend = {
          except: (issueId) => ne(postgres.issues.id, issueId),
          list: (query) =>
            db.transaction((tx) => selectLinkedRelationsPostgres(tx, query), {
              isolationLevel: "repeatable read",
              accessMode: "read only",
            }),
          removeIssue: (issueId) =>
            db.delete(postgres.issues).where(eq(postgres.issues.id, issueId)).pipe(Effect.asVoid),
        };
        yield* scenario(backend, seed);
      }),
    );
  }, 20000);
});
