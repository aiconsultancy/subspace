import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { sqliteReadSnapshot } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { issueRowsById } from "../src/issues";
import * as postgres from "../src/schema";
import { issueRowsByIdSqlite } from "../src/stores/issue-summary/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";

const one = "00000000-0000-4000-8000-0000000000a1";
const tracker = "00000000-0000-4000-8000-0000000000a2";
const foreign = "00000000-0000-4000-8000-0000000000a3";
const missing = "00000000-0000-4000-8000-0000000000a4";
const ids = [tracker, foreign, one, one.toUpperCase(), missing, one];
const now = new Date("2026-11-01T09:00:00.000Z");

function tenant(key: string) {
  const organisationId = crypto.randomUUID();
  const id = crypto.randomUUID();
  const projectId = crypto.randomUUID();
  const stateId = crypto.randomUUID();
  return {
    organisation: { id: organisationId, externalId: organisationId, provider: "dev" as const },
    member: { id, organisationId, subject: "ada", displayName: "Ada" },
    project: {
      id: projectId,
      organisationId,
      key,
      name: "Example project",
      leadId: id,
      createdByUserId: id,
      defaultStateId: stateId,
    },
    state: {
      id: stateId,
      organisationId,
      projectId,
      name: "Done",
      type: "completed" as const,
      position: 0,
    },
    issue: (issueId: string, number: number, type: "issue" | "tracker" = "issue") => ({
      id: issueId,
      organisationId,
      projectId,
      stateId,
      createdById: id,
      number,
      identifier: `${key}-${number}`,
      title: "Example issue",
      summary: "A sample issue",
      type,
      createdAt: now,
      updatedAt: now,
      lastActivityAt: now,
    }),
  };
}

function fixture() {
  const local = tenant("EXA");
  const other = tenant("OTH");
  const organisationId = local.organisation.id;
  const label = { id: crypto.randomUUID(), organisationId, name: "review", color: "#123456" };
  return {
    member: local.member,
    organisations: [local.organisation, other.organisation],
    members: [local.member, other.member],
    projects: [local.project, other.project],
    states: [local.state, other.state],
    issues: [
      local.issue(tracker, 1, "tracker"),
      {
        ...local.issue(one, 2),
        assigneeId: local.member.id,
        parentId: tracker,
        description: "Only detail reads should include this.",
      },
      other.issue(foreign, 1),
    ],
    label,
    labelLink: { organisationId, issueId: one, labelId: label.id },
    comment: {
      organisationId,
      issueId: one,
      authorId: local.member.id,
      body: "A comment.",
    },
    activity: {
      organisationId,
      issueId: one,
      actorId: local.member.id,
      kind: "issue.changed",
      data: { fields: ["title"] },
      createdAt: now,
    },
  };
}

function verify(items: Effect.Success<ReturnType<typeof issueRowsById>>) {
  expect(items.map(({ id }) => id)).toEqual([tracker, one, one]);
  expect(items[0]).toMatchObject({
    identifier: "EXA-1",
    type: "tracker",
    progress: { total: 1, done: 1, sample: [{ id: one, stateType: "completed" }] },
  });
  expect(items[1]).toMatchObject({
    identifier: "EXA-2",
    projectKey: "EXA",
    type: "issue",
    assignee: { displayName: "Ada" },
    labels: [{ name: "review" }],
    commentCount: 1,
    lastActivity: { kind: "issue.changed", actor: { type: "human" } },
  });
  expect(items[2]).toEqual(items[1]);
  expect(items[1]).not.toHaveProperty("description");
  expect(items[1]).not.toHaveProperty("titleKey");
  expect(items[1]).not.toHaveProperty("organisationId");
}

test("SQLite issue summaries retain selected facts, scope, input order and duplicates", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* db.insert(sqlite.organisations).values(data.organisations);
      yield* db.insert(sqlite.users).values(data.members);
      yield* db.insert(sqlite.projects).values(data.projects);
      yield* db
        .insert(sqlite.states)
        .values(data.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
      yield* db
        .insert(sqlite.issues)
        .values(data.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
      yield* db.insert(sqlite.labels).values(data.label);
      yield* db.insert(sqlite.issueLabels).values(data.labelLink);
      yield* db.insert(sqlite.comments).values(data.comment);
      yield* db.insert(sqlite.issueActivity).values(data.activity);
      const [member] = yield* db
        .select()
        .from(sqlite.users)
        .where(eq(sqlite.users.id, data.member.id));
      if (!member) return yield* Effect.die("Expected the seeded member.");
      verify(
        yield* sqliteReadSnapshot(db.transaction((tx) => issueRowsByIdSqlite(tx, member, ids))),
      );
    }),
  ));

describe.skipIf(!testDatabase)("PostgreSQL issue summaries", () => {
  test("preserves the same projection and request order", async () => {
    const database = await isolatedDatabase("issue_summaries");
    try {
      await Effect.runPromise(
        Effect.gen(function* () {
          const db = yield* Database;
          const data = fixture();
          yield* db.insert(postgres.organisations).values(data.organisations);
          const [member] = yield* db.insert(postgres.users).values(data.members).returning();
          yield* db.insert(postgres.projects).values(data.projects);
          yield* db.insert(postgres.states).values(data.states);
          yield* db.insert(postgres.issues).values(data.issues);
          yield* db.insert(postgres.labels).values(data.label);
          yield* db.insert(postgres.issueLabels).values(data.labelLink);
          yield* db.insert(postgres.comments).values(data.comment);
          yield* db.insert(postgres.issueActivity).values(data.activity);
          verify(yield* issueRowsById(db, member!, ids));
        }).pipe(Effect.provide(databaseLayer(database.url))),
      );
    } finally {
      await database.drop();
    }
  });
});
