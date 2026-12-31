import { Effect } from "effect";
import type { Database } from "../src/db";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import type { IssueChange } from "../src/updates";

export type PgDb = (typeof Database)["Service"];
export type LiveChange = IssueChange & {
  readonly organisationId: string;
  readonly projectId: string;
};

export type Project = { readonly id: string; readonly key: string; readonly stateId: string };
export type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly actor: string;
  readonly assignee: string;
  readonly mentioned: string;
  readonly inactive: string;
  readonly stranger: string;
  readonly home: Project;
  readonly other: Project;
  readonly unrelated: Project;
  readonly foreign: Project;
  readonly issue: string;
};

export const id = () => crypto.randomUUID();

function seedSqliteProject(
  db: SqliteDatabase,
  organisationId: string,
  leadId: string,
  key: string,
  name: string,
) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(sqlite.projects).values({
      id: projectId,
      organisationId,
      key,
      name,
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
    return { id: projectId, key, stateId };
  });
}

export function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `activity-${org}` },
      { id: otherOrg, provider: "dev", externalId: `activity-${otherOrg}` },
    ]);
    const actor = id();
    const assignee = id();
    const mentioned = id();
    const inactive = id();
    const stranger = id();
    yield* db.insert(sqlite.users).values([
      {
        id: actor,
        organisationId: org,
        subject: `${actor}@example.com`,
        displayName: "Ada Actor",
        role: "admin",
      },
      {
        id: assignee,
        organisationId: org,
        subject: `${assignee}@example.com`,
        displayName: "Bea Assignee",
      },
      {
        id: mentioned,
        organisationId: org,
        subject: `${mentioned}@example.com`,
        displayName: "Cleo Mentioned",
      },
      {
        id: inactive,
        organisationId: org,
        subject: `${inactive}@example.com`,
        displayName: "Ian Inactive",
        active: false,
      },
      {
        id: stranger,
        organisationId: otherOrg,
        subject: `${stranger}@example.com`,
        displayName: "Sam Stranger",
      },
    ]);
    const home = yield* seedSqliteProject(db, org, actor, "HOM", "Home project");
    const other = yield* seedSqliteProject(db, org, actor, "OTH", "Other project");
    const unrelated = yield* seedSqliteProject(db, org, actor, "UNR", "Unrelated project");
    const foreign = yield* seedSqliteProject(db, otherOrg, stranger, "FOR", "Foreign project");
    const issueId = id();
    yield* db.insert(sqlite.issues).values({
      id: issueId,
      organisationId: org,
      projectId: home.id,
      number: 1,
      identifier: `${home.key}-1`,
      ...issueTextValues({ title: "A mentioned issue", summary: "Example summary" }),
      stateId: home.stateId,
      assigneeId: assignee,
      createdById: actor,
    });
    return {
      org,
      otherOrg,
      actor,
      assignee,
      mentioned,
      inactive,
      stranger,
      home,
      other,
      unrelated,
      foreign,
      issue: issueId,
    } satisfies Fixture;
  });
}

function seedPostgresProject(
  db: PgDb,
  organisationId: string,
  leadId: string,
  key: string,
  name: string,
) {
  return Effect.gen(function* () {
    const projectId = id();
    const stateId = id();
    yield* db.insert(postgres.projects).values({
      id: projectId,
      organisationId,
      key,
      name,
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
    return { id: projectId, key, stateId };
  });
}

export function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    const org = id();
    const otherOrg = id();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `activity-${org}` },
      { id: otherOrg, provider: "dev", externalId: `activity-${otherOrg}` },
    ]);
    const actor = id();
    const assignee = id();
    const mentioned = id();
    const inactive = id();
    const stranger = id();
    yield* db.insert(postgres.users).values([
      {
        id: actor,
        organisationId: org,
        subject: `${actor}@example.com`,
        displayName: "Ada Actor",
        role: "admin",
      },
      {
        id: assignee,
        organisationId: org,
        subject: `${assignee}@example.com`,
        displayName: "Bea Assignee",
      },
      {
        id: mentioned,
        organisationId: org,
        subject: `${mentioned}@example.com`,
        displayName: "Cleo Mentioned",
      },
      {
        id: inactive,
        organisationId: org,
        subject: `${inactive}@example.com`,
        displayName: "Ian Inactive",
        active: false,
      },
      {
        id: stranger,
        organisationId: otherOrg,
        subject: `${stranger}@example.com`,
        displayName: "Sam Stranger",
      },
    ]);
    const home = yield* seedPostgresProject(db, org, actor, "HOM", "Home project");
    const other = yield* seedPostgresProject(db, org, actor, "OTH", "Other project");
    const unrelated = yield* seedPostgresProject(db, org, actor, "UNR", "Unrelated project");
    const foreign = yield* seedPostgresProject(db, otherOrg, stranger, "FOR", "Foreign project");
    const issueId = id();
    yield* db.insert(postgres.issues).values({
      id: issueId,
      organisationId: org,
      projectId: home.id,
      number: 1,
      identifier: `${home.key}-1`,
      title: "A mentioned issue",
      summary: "Example summary",
      stateId: home.stateId,
      assigneeId: assignee,
      createdById: actor,
    });
    return {
      org,
      otherOrg,
      actor,
      assignee,
      mentioned,
      inactive,
      stranger,
      home,
      other,
      unrelated,
      foreign,
      issue: issueId,
    } satisfies Fixture;
  });
}

export const parseChange = (payload: string) => JSON.parse(payload) as LiveChange;
