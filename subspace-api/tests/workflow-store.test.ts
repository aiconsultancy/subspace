import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import pg from "pg";
import { Database, databaseLayer } from "../src/db";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { replaceWorkflow } from "../src/workflow";
import { acrossOrganisationLock, isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";
import { scopeProjectForContributor } from "./scoped-project-fixture";
import {
  defaultOrder,
  postgresBackend,
  sqliteBackend,
  workflow,
  type Notice,
  type StateKey,
  type WorkflowBackend,
} from "./workflow-store-fixture";
import { trackerRefreshCases, type WorkflowCaseRunner } from "./workflow-tracker-cases";

/** The workflow cases that both engines must answer the same way. */
function cases(
  run: (use: (backend: WorkflowBackend) => Effect.Effect<void, unknown>) => Promise<void>,
) {
  test("renames and reorders states, versions the project once and writes nothing for an unchanged save", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin, editor } = b.members;
        const { states } = b;
        const order: readonly StateKey[] = [
          "triage",
          "backlog",
          "waiting",
          "todo",
          "doing",
          "done",
          "canceled",
          "duplicate",
        ];
        const rename = { triage: "Inbox", todo: "Ready", doing: "Building", canceled: "Dropped" };
        expect(yield* b.replace(admin, workflow(states, 1, { order, rename }))).toMatchObject({
          version: 2,
          defaultStateId: states.todo,
        });
        expect(yield* b.stateRows()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: states.triage, name: "Inbox", position: 0 }),
            expect.objectContaining({ id: states.waiting, position: 0 }),
            expect.objectContaining({
              id: states.todo,
              name: "Ready",
              position: 1,
              isDefault: true,
            }),
            expect.objectContaining({ id: states.doing, name: "Building" }),
          ]),
        );
        expect(yield* b.audits()).toEqual(["issueWorkflowReplaced"]);

        expect(yield* b.replace(admin, workflow(states, 2, { order, rename }))).toMatchObject({
          version: 2,
        });
        expect(yield* b.audits()).toEqual(["issueWorkflowReplaced"]);

        expect(yield* Effect.flip(b.replace(admin, workflow(states, 1)))).toMatchObject({
          status: 409,
          currentVersion: 2,
        });
        expect(yield* Effect.flip(b.replace(editor, workflow(states, 2)))).toMatchObject({
          status: 403,
        });
        expect(
          yield* Effect.flip(
            b.replace(
              admin,
              workflow(states, 2, { order: defaultOrder.filter((key) => key !== "canceled") }),
            ),
          ),
        ).toMatchObject({
          status: 400,
          detail:
            "Retain every existing state and its type, use unique names and choose one open default.",
        });
        expect(
          yield* Effect.flip(b.replace(admin, workflow(states, 2, { rename: { doing: "todo" } }))),
        ).toMatchObject({ status: 400 });
        expect(yield* b.project()).toMatchObject({ version: 2 });
      }),
    ));

  test("matches state identifiers exactly, so an upper-case identifier is not the stored state", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const { states } = b;
        const draft = workflow(states, 1);
        const input = {
          ...draft,
          states: draft.states.map((state) =>
            state.id === states.doing ? { ...state, id: state.id.toUpperCase() } : state,
          ),
        };
        expect(yield* Effect.flip(b.replace(admin, input))).toMatchObject({ status: 400 });
        expect(
          yield* Effect.flip(b.remove(admin, states.waiting.toUpperCase(), { version: 1 })),
        ).toMatchObject({ status: 404, detail: "Workflow state not found." });
        expect(
          yield* Effect.flip(
            b.remove(admin, states.waiting, {
              version: 1,
              replacementStateId: states.doing.toUpperCase(),
            }),
          ),
        ).toMatchObject({ status: 400, detail: "Choose a replacement state from this project." });
        expect(yield* b.project()).toMatchObject({ version: 1 });
      }),
    ));

  test("removes a state, moves its issues and derives the parent tracker, with activity, audit and events", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const { states } = b;
        const tracker = yield* b.seedIssue({ number: 1, stateId: states.todo, type: "tracker" });
        const child = yield* b.seedIssue({ number: 2, stateId: states.waiting, parentId: tracker });

        expect(
          yield* b.remove(admin, states.waiting, { version: 1, replacementStateId: states.doing }),
        ).toMatchObject({ version: 2 });
        expect(yield* b.issue(child)).toEqual({
          stateId: states.doing,
          version: 2,
          readyForAgents: false,
          estimate: null,
        });
        expect(yield* b.issue(tracker)).toMatchObject({ stateId: states.doing, version: 2 });
        expect(yield* b.activity(child)).toEqual(["issue.changed"]);
        expect(yield* b.activity(tracker)).toEqual(["issue.state-derived"]);
        expect((yield* b.events(child)).map(({ action }) => action)).toEqual(["issueUpdated"]);
        expect((yield* b.events(tracker)).map(({ action }) => action)).toEqual(["issueUpdated"]);
        expect(yield* b.audits()).toEqual(["issueWorkflowStateDeleted"]);
        expect((yield* b.stateRows()).map(({ id }) => id)).not.toContain(states.waiting);
      }),
    ));

  test("clears readiness on an issue whose removal moves it to a terminal state", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const { states } = b;
        const issue = yield* b.seedIssue({
          number: 1,
          stateId: states.waiting,
          readyForAgents: true,
        });

        expect(
          yield* b.remove(admin, states.waiting, { version: 1, replacementStateId: states.done }),
        ).toMatchObject({ version: 2 });
        expect(yield* b.issue(issue)).toEqual({
          stateId: states.done,
          version: 2,
          readyForAgents: false,
          estimate: null,
        });
        expect(yield* b.activity(issue)).toEqual(["issue.changed"]);
        expect((yield* b.events(issue)).map(({ action }) => action)).toEqual(["issueUpdated"]);
      }),
    ));

  test("previews and remaps estimates to the nearest point on the new scale, refusing a stale version", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const { states } = b;
        const first = yield* b.seedIssue({ number: 1, stateId: states.todo, estimate: 4 });
        const second = yield* b.seedIssue({ number: 2, stateId: states.todo, estimate: 4 });
        const third = yield* b.seedIssue({ number: 3, stateId: states.todo, estimate: 8 });
        yield* b.seedIssue({ number: 4, stateId: states.todo });

        expect(yield* b.preview(admin, "fibonacci")).toEqual({
          scale: "fibonacci",
          issuesWithEstimate: 3,
          mappings: [{ from: 4, to: 5, issues: 2 }],
        });
        expect(yield* b.changeScale(admin, { version: 1, scale: "fibonacci" })).toMatchObject({
          project: { version: 2 },
          changes: { issuesMapped: 2 },
        });
        expect(yield* b.issue(first)).toMatchObject({ estimate: 5, version: 2 });
        expect(yield* b.issue(second)).toMatchObject({ estimate: 5 });
        expect(yield* b.issue(third)).toMatchObject({ estimate: 8, version: 1 });
        expect(yield* b.activity(first)).toEqual(["issue.changed"]);
        expect(yield* b.activity(third)).toEqual([]);
        expect((yield* b.events(first)).map(({ action }) => action)).toEqual(["issueUpdated"]);
        expect(yield* b.audits()).toEqual(["issueEstimateScaleUpdated"]);
        expect(yield* b.preview(admin, "fibonacci")).toMatchObject({ mappings: [] });
        expect(
          yield* Effect.flip(b.changeScale(admin, { version: 1, scale: "tShirt" })),
        ).toMatchObject({ status: 409, currentVersion: 2 });
      }),
    ));

  test("refuses a removal that needs a human approval, leaving the issue, its readiness and activity unchanged", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const { states } = b;
        yield* b.setApprovalTypes(["general"]);
        const issue = yield* b.seedIssue({
          number: 1,
          stateId: states.waiting,
          readyForAgents: true,
        });
        yield* b.seedDocument(issue, "DOC-1");

        expect(
          yield* Effect.flip(
            b.remove(admin, states.waiting, { version: 1, replacementStateId: states.doing }),
          ),
        ).toMatchObject({ status: 409, detail: "DOC-1 needs human approval of revision 1." });
        expect(yield* b.issue(issue)).toEqual({
          stateId: states.waiting,
          version: 1,
          readyForAgents: true,
          estimate: null,
        });
        expect(yield* b.activity(issue)).toEqual([]);
        expect(yield* b.events(issue)).toEqual([]);
        expect(yield* b.audits()).toEqual([]);
        expect(yield* b.project()).toMatchObject({ version: 1 });
      }),
    ));

  test("rolls back a removal and a rename when their audit write fails, leaving no activity, readiness change or event", () =>
    run((b) =>
      Effect.gen(function* () {
        const { admin } = b.members;
        const { states } = b;
        const issue = yield* b.seedIssue({
          number: 1,
          stateId: states.waiting,
          readyForAgents: true,
        });

        expect(
          yield* Effect.flip(
            b.failingRemove(admin, states.waiting, { version: 1, replacementStateId: states.done }),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect(yield* b.issue(issue)).toEqual({
          stateId: states.waiting,
          version: 1,
          readyForAgents: true,
          estimate: null,
        });
        expect(yield* b.activity(issue)).toEqual([]);
        expect(yield* b.events(issue)).toEqual([]);
        expect((yield* b.stateRows()).map(({ id }) => id)).toContain(states.waiting);

        expect(
          yield* Effect.flip(
            b.failingReplace(admin, workflow(states, 1, { rename: { todo: "Ready" } })),
          ),
        ).toBeInstanceOf(EffectDrizzleQueryError);
        expect((yield* b.stateRows()).find(({ id }) => id === states.todo)).toMatchObject({
          name: "Todo",
        });
        expect(yield* b.project()).toMatchObject({ version: 1 });
        expect(yield* b.audits()).toEqual([]);
      }),
    ));
}

describe("SQLite workflow store", () => {
  const run: WorkflowCaseRunner = (use, includeOtherProject) =>
    withSqlite((db, path) => Effect.flatMap(sqliteBackend(db, path, includeOtherProject), use));
  cases(run);
  trackerRefreshCases(run);

  test("publishes the removal's committed state only after it commits", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db, path);
        const { states } = b;
        const child = yield* b.seedIssue({ number: 1, stateId: states.waiting });
        yield* b.remove(b.members.admin, states.waiting, {
          version: 1,
          replacementStateId: states.doing,
        });
        expect(yield* b.events(child)).toEqual([{ action: "issueUpdated", stateId: states.doing }]);
      }),
    ));

  test("requires workflow authority from the current scoped membership", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db, path);
        const { admin, editor } = b.members;
        yield* scopeProjectForContributor((statement) => db.run(statement), {
          organisationId: admin.organisationId,
          projectId: b.web,
          ownerId: admin.id,
          contributorId: editor.id,
        });

        const request: Member = { ...editor, role: "admin" };
        expect(
          yield* Effect.flip(b.changeScale(request, { version: 1, scale: "fibonacci" })),
        ).toMatchObject({ status: 403, detail: expect.stringContaining("human project lead") });
        expect(yield* b.project()).toMatchObject({ version: 1 });
        expect(yield* b.audits()).toEqual([]);
      }),
    ));

  test("writes the comparison key of each renamed or added state with its name", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db, path);
        const draft = workflow(b.states, 1, { rename: { done: "ÉTAT" } });
        yield* b.replace(b.members.admin, {
          ...draft,
          states: [...draft.states, { name: "Ébauche", type: "backlog", isDefault: false }],
        });
        const rows = yield* db
          .select({
            id: sqlite.states.id,
            name: sqlite.states.name,
            nameKey: sqlite.states.nameKey,
          })
          .from(sqlite.states);
        expect(rows.find(({ id }) => id === b.states.done)).toEqual({
          id: b.states.done,
          name: "ÉTAT",
          nameKey: "état",
        });
        expect(rows.find(({ name }) => name === "Ébauche")?.nameKey).toBe("ébauche");
      }),
    ));

  test("a rolled-back removal leaves no foreign-key violations", () =>
    withSqlite((db, path) =>
      Effect.gen(function* () {
        const b = yield* sqliteBackend(db, path);
        const { states } = b;
        yield* b.seedIssue({ number: 1, stateId: states.waiting, readyForAgents: true });
        yield* Effect.flip(
          b.failingRemove(b.members.admin, states.waiting, {
            version: 1,
            replacementStateId: states.done,
          }),
        );
        expect(yield* db.$client`PRAGMA foreign_key_check`).toEqual([]);
      }),
    ));
});

describe.skipIf(!testDatabase)("PostgreSQL workflow store", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>> | undefined;
  let listener: pg.Client | undefined;
  const notified: Notice[] = [];
  beforeAll(async () => {
    database = await isolatedDatabase("workflow_store");
    listener = new pg.Client({ connectionString: database.url });
    await listener.connect();
    await listener.query("LISTEN subspace_issues");
    listener.on("notification", (message) => {
      if (message.channel !== "subspace_issues" || !message.payload) return;
      notified.push(JSON.parse(message.payload) as Notice);
    });
  });
  afterAll(async () => {
    await listener?.end();
    await database?.drop();
  });

  const run: WorkflowCaseRunner = (use, includeOtherProject) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) =>
        Effect.flatMap(postgresBackend(db, notified, includeOtherProject), use),
      ).pipe(Effect.provide(databaseLayer(database!.url))),
    );
  cases(run);
  trackerRefreshCases(run);

  test("a version bump committed while a change waits for the organisation lock makes the change stale", async () => {
    const url = database!.url;
    await Effect.runPromise(
      Effect.flatMap(Database, (db) =>
        Effect.gen(function* () {
          const b = yield* postgresBackend(db, notified);
          const { admin } = b.members;
          const pending = yield* Effect.promise(() =>
            acrossOrganisationLock(
              url,
              admin.organisationId,
              () =>
                Effect.runPromise(
                  Effect.flip(
                    replaceWorkflow(
                      admin,
                      "WEB",
                      workflow(b.states, 1, { rename: { todo: "Ready" } }),
                    ).pipe(Effect.provide(databaseLayer(url))),
                  ),
                ),
              () =>
                database!.client.query("UPDATE projects SET version = 2 WHERE id = $1", [b.web]),
            ),
          );
          expect(pending).toMatchObject({ status: 409, currentVersion: 2 });
          expect(yield* b.stateRows()).toEqual(
            expect.arrayContaining([expect.objectContaining({ id: b.states.todo, name: "Todo" })]),
          );
        }),
      ).pipe(Effect.provide(databaseLayer(url))),
    );
  });
});
