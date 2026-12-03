import { describe } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import {
  activeApprovalUser,
  activeApprovalUserSqlite,
  approvalCandidates,
  approvalCandidatesSqlite,
  listApprovalCandidates,
  validateApprovalApprovers,
  validateApprovalApproversSqlite,
} from "../src/approval-approvers";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import * as postgres from "../src/schema";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import {
  type ApprovalBackend,
  type ApprovalFixture,
  approvalFixture,
  approvalScenarios,
  type ApprovalHarness,
} from "./approval-approvers-scenarios";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];

function seedSqlite(db: SqliteDatabase, data: ApprovalFixture) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(sqlite.organisations).values([
        {
          id: data.organisationId,
          provider: "dev",
          externalId: data.organisationId,
          initiativeAccessMode: data.initiativeAccessMode,
        },
        { id: data.foreignOrganisationId, provider: "dev", externalId: data.foreignOrganisationId },
      ]);
      yield* tx.insert(sqlite.users).values([
        ...Object.values(data.users).map((user) => ({
          ...user,
          ...("agentRank" in user ? agentNameValues({ name: user.displayName }) : {}),
        })),
        data.foreign,
      ]);
      yield* tx
        .insert(sqlite.initiatives)
        .values([
          data.initiatives.root,
          data.initiatives.child,
          data.initiatives.archived,
          data.initiatives.underArchived,
        ]);
      yield* tx.insert(sqlite.initiativeMemberships).values(data.memberships);
      yield* tx.insert(sqlite.initiativeStakeholders).values(data.stakeholders);
    }),
  );
}

function seedSqliteProject(db: SqliteDatabase, data: ApprovalFixture) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const stateId = crypto.randomUUID();
      const projectId = crypto.randomUUID();
      yield* tx.insert(sqlite.projects).values({
        id: projectId,
        organisationId: data.organisationId,
        key: "APP",
        name: "App",
        leadId: data.users.childOwner.id,
        createdByUserId: data.users.childOwner.id,
        defaultStateId: stateId,
        initiativeId: data.initiatives.child.id,
      });
      yield* tx.insert(sqlite.states).values({
        id: stateId,
        organisationId: data.organisationId,
        projectId,
        ...workflowStateNameValues({ name: "Todo" }),
        type: "unstarted",
        position: 1,
        isDefault: true,
      });
    }),
  );
}

function sqliteBackend(db: SqliteDatabase): ApprovalBackend {
  return {
    member: (id) =>
      db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.id, id))
        .pipe(Effect.map(([row]) => ({ ...row!, source: "rest" as const }) satisfies Member)),
    candidates: (member, initiativeId, onlyUserId) =>
      approvalCandidatesSqlite(db, member, initiativeId, onlyUserId),
    validate: (member, initiativeId, input, enabled) =>
      validateApprovalApproversSqlite(db, member, initiativeId, input, enabled),
    active: (member, id) => activeApprovalUserSqlite(db, member, id),
    seedProject: (data) => seedSqliteProject(db, data),
    list: (member, reference) =>
      listApprovalCandidates(member, reference).pipe(
        Effect.provideService(SelectedDatabase, {
          backend: "sqlite",
          ...sqliteIssueActivity(db, () => Effect.void),
        }),
      ),
  };
}

const sqliteHarness: ApprovalHarness = (mode, use) =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const data = approvalFixture(mode);
      yield* seedSqlite(db, data);
      return yield* use(sqliteBackend(db), data);
    }),
  );

function seedPostgres(db: PgDb, data: ApprovalFixture) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      yield* tx.insert(postgres.organisations).values([
        {
          id: data.organisationId,
          provider: "dev",
          externalId: data.organisationId,
          initiativeAccessMode: data.initiativeAccessMode,
        },
        { id: data.foreignOrganisationId, provider: "dev", externalId: data.foreignOrganisationId },
      ]);
      yield* tx.insert(postgres.users).values([...Object.values(data.users), data.foreign]);
      yield* tx
        .insert(postgres.initiatives)
        .values([
          data.initiatives.root,
          data.initiatives.child,
          data.initiatives.archived,
          data.initiatives.underArchived,
        ]);
      yield* tx.insert(postgres.initiativeMemberships).values(data.memberships);
      yield* tx.insert(postgres.initiativeStakeholders).values(data.stakeholders);
    }),
  );
}

function seedPostgresProject(db: PgDb, data: ApprovalFixture) {
  return db.transaction((tx) =>
    Effect.gen(function* () {
      const stateId = crypto.randomUUID();
      const projectId = crypto.randomUUID();
      yield* tx.insert(postgres.projects).values({
        id: projectId,
        organisationId: data.organisationId,
        key: "APP",
        name: "App",
        leadId: data.users.childOwner.id,
        createdByUserId: data.users.childOwner.id,
        defaultStateId: stateId,
        initiativeId: data.initiatives.child.id,
      });
      yield* tx.insert(postgres.states).values({
        id: stateId,
        organisationId: data.organisationId,
        projectId,
        name: "Todo",
        type: "unstarted",
        position: 1,
        isDefault: true,
      });
    }),
  );
}

function postgresBackend(db: PgDb): ApprovalBackend {
  return {
    member: (id) =>
      db
        .select()
        .from(postgres.users)
        .where(eq(postgres.users.id, id))
        .pipe(Effect.map(([row]) => ({ ...row!, source: "rest" as const }) satisfies Member)),
    candidates: (member, initiativeId, onlyUserId) =>
      approvalCandidates(db, member, initiativeId, onlyUserId),
    validate: (member, initiativeId, input, enabled) =>
      validateApprovalApprovers(db, member, initiativeId, input, enabled),
    active: (member, id) => activeApprovalUser(db, member, id),
    seedProject: (data) => seedPostgresProject(db, data),
    list: (member, reference) =>
      listApprovalCandidates(member, reference).pipe(
        Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
      ),
  };
}

const postgresHarness: ApprovalHarness = async (mode, use) => {
  const database = await isolatedDatabase("approval_approvers");
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* Database;
        const data = approvalFixture(mode);
        yield* seedPostgres(db, data);
        return yield* use(postgresBackend(db), data);
      }).pipe(Effect.provide(databaseLayer(database.url))),
    );
  } finally {
    await database.drop();
  }
};

describe("SQLite approval approvers", () => {
  approvalScenarios(sqliteHarness);
});

describe.skipIf(!testDatabase)("PostgreSQL approval approvers", () => {
  approvalScenarios(postgresHarness);
});
