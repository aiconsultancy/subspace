import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { SqliteDatabase } from "../src/db/sqlite";
import {
  type IssueText,
  issueTextChanges,
  issueTextValues,
  workflowStateNameChanges,
  workflowStateNameValues,
} from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { withSqlite } from "./local-sqlite";

type Workspace = {
  readonly organisationId: string;
  readonly userId: string;
  readonly projectId: string;
  readonly stateId: string;
};

function seedWorkspace(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const organisationId = crypto.randomUUID();
    const userId = crypto.randomUUID();
    const projectId = crypto.randomUUID();
    const stateId = crypto.randomUUID();
    yield* db
      .insert(sqlite.organisations)
      .values({ id: organisationId, provider: "dev", externalId: organisationId });
    yield* db
      .insert(sqlite.users)
      .values({ id: userId, organisationId, subject: userId, displayName: "Ada" });
    yield* db.insert(sqlite.projects).values({
      id: projectId,
      organisationId,
      key: "TXT",
      name: "Text",
      leadId: userId,
      createdByUserId: userId,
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
    return { organisationId, userId, projectId, stateId } satisfies Workspace;
  });
}

function issueRow(workspace: Workspace, number: number, text: IssueText) {
  return {
    id: crypto.randomUUID(),
    organisationId: workspace.organisationId,
    projectId: workspace.projectId,
    stateId: workspace.stateId,
    createdById: workspace.userId,
    number,
    identifier: `TXT-${number}`,
    ...issueTextValues(text),
  };
}

const readIssue = (db: SqliteDatabase, id: string) =>
  db
    .select({
      title: sqlite.issues.title,
      titleKey: sqlite.issues.titleKey,
      summary: sqlite.issues.summary,
      summaryKey: sqlite.issues.summaryKey,
      description: sqlite.issues.description,
      descriptionKey: sqlite.issues.descriptionKey,
    })
    .from(sqlite.issues)
    .where(eq(sqlite.issues.id, id))
    .pipe(Effect.map(([row]) => row));

const readState = (db: SqliteDatabase, id: string) =>
  db
    .select({ name: sqlite.states.name, nameKey: sqlite.states.nameKey })
    .from(sqlite.states)
    .where(eq(sqlite.states.id, id))
    .pipe(Effect.map(([row]) => row));

const omitted = (values: Record<string, unknown>) =>
  Object.keys(values)
    .filter((key) => values[key] === undefined)
    .sort();

describe("SQLite comparison keys for issue and workflow state text", () => {
  test("the helpers write only the source text and its keys, and omit only the fields not given", () => {
    expect(Object.keys(issueTextValues({ title: "Alpha", summary: "Beta" })).sort()).toEqual([
      "description",
      "descriptionKey",
      "summary",
      "summaryKey",
      "title",
      "titleKey",
    ]);
    expect(issueTextValues({ title: "Alpha", summary: "Beta" })).toMatchObject({
      description: null,
      descriptionKey: null,
    });
    expect(omitted(issueTextChanges({ title: "Alpha" }))).toEqual([
      "description",
      "descriptionKey",
      "summary",
      "summaryKey",
    ]);
    expect(omitted(issueTextChanges({ description: null }))).toEqual([
      "summary",
      "summaryKey",
      "title",
      "titleKey",
    ]);
    expect(issueTextChanges({ description: null })).toMatchObject({
      description: null,
      descriptionKey: null,
    });
    expect(omitted(workflowStateNameChanges({}))).toEqual(["name", "nameKey"]);
  });

  test("Unicode text stores the reference comparison key beside its source", async () => {
    const result = await withSqlite((db) =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace(db);
        const issue = issueRow(workspace, 1, {
          title: "İZMİR ÄÖ ẞ Б Σ ΟΣ",
          summary: "É/E\u0301/Ⓐ/\u{10570}",
          description: "\u{10400} 🙂",
        });
        yield* db.insert(sqlite.issues).values(issue);
        const [lowered] = yield* db
          .select({ lowered: sql<string>`lower(${sqlite.issues.title})` })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, issue.id));
        return { row: yield* readIssue(db, issue.id), lowered: lowered?.lowered };
      }),
    );

    expect(result.row).toEqual({
      title: "İZMİR ÄÖ ẞ Б Σ ΟΣ",
      titleKey: "izmir äö ß б σ οσ",
      summary: "É/E\u0301/Ⓐ/\u{10570}",
      summaryKey: "é/e\u0301/Ⓐ/\u{10570}",
      description: "\u{10400} 🙂",
      descriptionKey: "\u{10428} 🙂",
    });
    expect(result.lowered).not.toBe(result.row?.titleKey);
  });

  test("sparse updates change only the fields they name, and a null description clears its key", async () => {
    const result = await withSqlite((db) =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace(db);
        const issue = issueRow(workspace, 1, {
          title: "Ångström",
          summary: "Summary",
          description: "Ωmega",
        });
        yield* db.insert(sqlite.issues).values(issue);
        yield* db
          .update(sqlite.issues)
          .set(issueTextChanges({ title: "ÉCOLE" }))
          .where(eq(sqlite.issues.id, issue.id));
        const renamed = yield* readIssue(db, issue.id);
        yield* db
          .update(sqlite.issues)
          .set(issueTextChanges({ description: null }))
          .where(eq(sqlite.issues.id, issue.id));
        const cleared = yield* readIssue(db, issue.id);
        yield* db
          .update(sqlite.issues)
          .set(issueTextChanges({ description: "ÉTÉ" }))
          .where(eq(sqlite.issues.id, issue.id));
        const restored = yield* readIssue(db, issue.id);
        yield* db
          .update(sqlite.states)
          .set(workflowStateNameChanges({ name: "ÉTAT" }))
          .where(eq(sqlite.states.id, workspace.stateId));
        const state = yield* readState(db, workspace.stateId);
        return { renamed, cleared, restored, state };
      }),
    );

    expect(result.renamed).toEqual({
      title: "ÉCOLE",
      titleKey: "école",
      summary: "Summary",
      summaryKey: "summary",
      description: "Ωmega",
      descriptionKey: "ωmega",
    });
    expect(result.cleared).toEqual({
      title: "ÉCOLE",
      titleKey: "école",
      summary: "Summary",
      summaryKey: "summary",
      description: null,
      descriptionKey: null,
    });
    expect(result.restored).toEqual({
      title: "ÉCOLE",
      titleKey: "école",
      summary: "Summary",
      summaryKey: "summary",
      description: "ÉTÉ",
      descriptionKey: "été",
    });
    expect(result.state).toEqual({ name: "ÉTAT", nameKey: "état" });
  });

  test("a rolled back write leaves the source text and its keys unchanged", async () => {
    const result = await withSqlite((db) =>
      Effect.gen(function* () {
        const workspace = yield* seedWorkspace(db);
        const issue = issueRow(workspace, 1, {
          title: "Ångström",
          summary: "Summary",
          description: "Ωmega",
        });
        yield* db.insert(sqlite.issues).values(issue);
        const failure = yield* Effect.flip(
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .update(sqlite.issues)
                .set(issueTextChanges({ title: "ÉCOLE", description: null }))
                .where(eq(sqlite.issues.id, issue.id));
              yield* tx
                .update(sqlite.states)
                .set(workflowStateNameChanges({ name: "ÉTAT" }))
                .where(eq(sqlite.states.id, workspace.stateId));
              yield* tx
                .insert(sqlite.issues)
                .values(issueRow(workspace, 2, { title: "Éclair", summary: "Rolled back" }));
              return yield* Effect.fail("rolled back");
            }),
          ),
        );
        const issues = yield* db
          .select({ id: sqlite.issues.id })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.projectId, workspace.projectId));
        return {
          failure,
          issue: yield* readIssue(db, issue.id),
          state: yield* readState(db, workspace.stateId),
          issueCount: issues.length,
        };
      }),
    );

    expect(result.failure).toBe("rolled back");
    expect(result.issue).toEqual({
      title: "Ångström",
      titleKey: "ångström",
      summary: "Summary",
      summaryKey: "summary",
      description: "Ωmega",
      descriptionKey: "ωmega",
    });
    expect(result.state).toEqual({ name: "Todo", nameKey: "todo" });
    expect(result.issueCount).toBe(1);
  });
});
