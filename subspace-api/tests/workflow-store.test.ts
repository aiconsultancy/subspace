import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { Database as SqliteFile } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import pg from "pg";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import { editIssue } from "../src/issues";
import * as postgres from "../src/schema";
import {
  sqliteIssueActivity,
  type IssueActivityPublisher,
} from "../src/stores/issue-activity/sqlite";
import type { EstimateScale, StateType, WorkflowStore } from "../src/stores/workflow/contract";
import {
  type DeleteStateInput,
  deleteStateWith,
  type EstimateScaleInput,
  type ReplaceWorkflowInput,
  replaceWorkflowWith,
} from "../src/stores/workflow/policy";
import { workflowPostgres } from "../src/stores/workflow/postgres";
import {
  changeEstimateScaleSqlite,
  deleteStateSqlite,
  previewEstimatesSqlite,
  replaceWorkflowSqlite,
  workflowSqlite,
} from "../src/stores/workflow/sqlite";
import {
  changeEstimateScale,
  deleteState,
  previewEstimates,
  replaceWorkflow,
} from "../src/workflow";
import { acrossOrganisationLock, isolatedDatabase, testDatabase } from "./entra-stack";
import { withSqlite } from "./local-sqlite";
import { scopeProjectForContributor } from "./scoped-project-fixture";

type Role = "admin" | "editor";
type StateKey =
  | "triage"
  | "backlog"
  | "todo"
  | "waiting"
  | "doing"
  | "done"
  | "canceled"
  | "duplicate";
type ProjectView = { readonly version: number; readonly defaultStateId: string | null };
type ScaleResult = {
  readonly project: ProjectView;
  readonly changes: { readonly issuesMapped: number };
};
type Preview = {
  readonly scale: string;
  readonly issuesWithEstimate: number;
  readonly mappings: readonly {
    readonly from: number;
    readonly to: number;
    readonly issues: number;
  }[];
};
type StateView = {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly position: number;
  readonly isDefault: boolean;
};
type IssueView = {
  readonly stateId: string;
  readonly version: number;
  readonly readyForAgents: boolean;
  readonly estimate: number | null;
};
type Published = { readonly action: string; readonly stateId: string | null };
type Notice = { readonly issueId: string; readonly action: string };
type IssueSeed = {
  readonly number: number;
  readonly project?: "other";
  readonly stateId: string;
  readonly type?: "issue" | "tracker";
  readonly parentId?: string;
  readonly readyForAgents?: boolean;
  readonly estimate?: number;
};
type Backend = {
  readonly members: Record<Role, Member>;
  readonly states: Record<StateKey, string>;
  readonly web: string;
  readonly otherStates: { readonly todo: string; readonly doing: string };
  readonly renameIssue: (member: Member, issueId: string) => Effect.Effect<unknown, unknown>;
  readonly seedIssue: (row: IssueSeed) => Effect.Effect<string, unknown>;
  readonly seedDocument: (issueId: string, reference: string) => Effect.Effect<void, unknown>;
  readonly setApprovalTypes: (types: readonly string[]) => Effect.Effect<void, unknown>;
  readonly replace: (
    member: Member,
    input: ReplaceWorkflowInput,
  ) => Effect.Effect<ProjectView, unknown>;
  readonly failingReplace: (
    member: Member,
    input: ReplaceWorkflowInput,
  ) => Effect.Effect<ProjectView, unknown>;
  readonly remove: (
    member: Member,
    stateId: string,
    input: DeleteStateInput,
  ) => Effect.Effect<ProjectView, unknown>;
  readonly failingRemove: (
    member: Member,
    stateId: string,
    input: DeleteStateInput,
  ) => Effect.Effect<ProjectView, unknown>;
  readonly preview: (member: Member, scale: EstimateScale) => Effect.Effect<Preview, unknown>;
  readonly changeScale: (
    member: Member,
    input: EstimateScaleInput,
  ) => Effect.Effect<ScaleResult, unknown>;
  readonly stateRows: () => Effect.Effect<readonly StateView[], unknown>;
  readonly project: () => Effect.Effect<ProjectView, unknown>;
  readonly issue: (id: string) => Effect.Effect<IssueView, unknown>;
  readonly activity: (issueId: string) => Effect.Effect<readonly string[], unknown>;
  readonly audits: () => Effect.Effect<readonly string[], unknown>;
  readonly events: (issueId: string) => Effect.Effect<readonly Published[], unknown>;
};

const id = () => crypto.randomUUID();
const sorted = (values: readonly string[]) => [...values].sort();

const stateKeys: readonly StateKey[] = [
  "triage",
  "backlog",
  "todo",
  "waiting",
  "doing",
  "done",
  "canceled",
  "duplicate",
];
const stateName: Record<StateKey, string> = {
  triage: "Triage",
  backlog: "Backlog",
  todo: "Todo",
  waiting: "Waiting",
  doing: "In progress",
  done: "Done",
  canceled: "Cancelled",
  duplicate: "Duplicate",
};
const stateType: Record<StateKey, StateType> = {
  triage: "triage",
  backlog: "backlog",
  todo: "unstarted",
  waiting: "unstarted",
  doing: "started",
  done: "completed",
  canceled: "canceled",
  duplicate: "duplicate",
};

/** The seeded order: Todo is the default, Waiting the second unstarted state. */
const defaultOrder: readonly StateKey[] = stateKeys;

function workflow(
  states: Record<StateKey, string>,
  version: number,
  options: {
    readonly order?: readonly StateKey[];
    readonly rename?: Partial<Record<StateKey, string>>;
  } = {},
): ReplaceWorkflowInput {
  const { order = defaultOrder, rename = {} } = options;
  return {
    version,
    states: order.map((key) => ({
      id: states[key],
      name: rename[key] ?? stateName[key],
      type: stateType[key],
      isDefault: key === "todo",
    })),
  };
}

function fixture() {
  const org = id();
  const people = { admin: id(), editor: id() };
  const web = id();
  const other = id();
  const otherStates = { todo: id(), doing: id() };
  const states = Object.fromEntries(stateKeys.map((key) => [key, id()])) as Record<
    StateKey,
    string
  >;
  return {
    org,
    people,
    web,
    other,
    otherStates,
    states,
    organisations: [{ id: org, provider: "dev" as const, externalId: `workflow-${org}` }],
    users: [
      {
        id: people.admin,
        organisationId: org,
        subject: `${people.admin}@example.com`,
        displayName: "Ada Admin",
        role: "admin" as const,
      },
      {
        id: people.editor,
        organisationId: org,
        subject: `${people.editor}@example.com`,
        displayName: "Eve Editor",
      },
    ],
    projectRows: [
      { id: web, key: "WEB", name: "Web", defaultStateId: states.todo },
      { id: other, key: "OPS", name: "Operations", defaultStateId: otherStates.todo },
    ].map((project) => ({
      ...project,
      organisationId: org,
      leadId: people.admin,
      createdByUserId: people.admin,
    })),
    stateRows: [
      ...stateKeys.map((key) => ({ id: states[key], projectId: web, key })),
      { id: otherStates.todo, projectId: other, key: "todo" as const },
      { id: otherStates.doing, projectId: other, key: "doing" as const },
    ].map(({ id, projectId, key }) => ({
      id,
      organisationId: org,
      projectId,
      name: stateName[key],
      type: stateType[key],
      position: key === "waiting" ? 1 : 0,
      isDefault: key === "todo",
    })),
  };
}

type Fixture = ReturnType<typeof fixture>;

function membersById(rows: readonly Member[], people: Fixture["people"]): Record<Role, Member> {
  const at = (userId: string) => rows.find((row) => row.id === userId)!;
  return { admin: at(people.admin), editor: at(people.editor) };
}

/** Refuses the write after the store has recorded it, so the transaction must roll it back. */
function auditFailure(store: WorkflowStore): WorkflowStore {
  return {
    ...store,
    audit: (member, fields) =>
      Effect.andThen(
        store.audit(member, fields),
        Effect.fail(
          new EffectDrizzleQueryError({
            query: "test audit",
            params: undefined,
            cause: new Error("failed before commit"),
          }),
        ),
      ),
  };
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(sqlite.organisations).values(data.organisations);
    const rows = yield* db.insert(sqlite.users).values(data.users).returning();
    yield* db.insert(sqlite.projects).values(data.projectRows);
    yield* db
      .insert(sqlite.states)
      .values(data.stateRows.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
    return { data, members: membersById(rows, data.people) };
  });
}

function seedPostgres(db: (typeof Database)["Service"]) {
  return Effect.gen(function* () {
    const data = fixture();
    yield* db.insert(postgres.organisations).values(data.organisations);
    const rows = yield* db.insert(postgres.users).values(data.users).returning();
    yield* db.insert(postgres.projects).values(data.projectRows);
    yield* db.insert(postgres.states).values(data.stateRows);
    return { data, members: membersById(rows, data.people) };
  });
}

function sqliteBackend(db: SqliteDatabase, path: string) {
  return Effect.gen(function* () {
    const { data, members } = yield* seedSqlite(db);
    const web = data.web;
    const published: (Published & { readonly issueId: string })[] = [];
    // The publisher runs after the transaction commits, so it sees the committed state through a second connection.
    const publish: IssueActivityPublisher = (payload) =>
      Effect.sync(() => {
        const change = JSON.parse(payload) as { issueId: string; action: string };
        const reader = new SqliteFile(path, { readonly: true });
        try {
          const row = reader
            .query<{ state_id: string }, [string]>("SELECT state_id FROM issues WHERE id = ?")
            .get(change.issueId);
          published.push({
            issueId: change.issueId,
            action: change.action,
            stateId: row?.state_id ?? null,
          });
        } finally {
          reader.close();
        }
      });
    const activity = sqliteIssueActivity(db, publish);
    return {
      members,
      states: data.states,
      web,
      renameIssue: (member, issueId) =>
        editIssue(member, issueId, { version: 1, title: "Renamed issue" }).pipe(
          Effect.provideService(SelectedDatabase, { backend: "sqlite", ...activity }),
        ),
      otherStates: data.otherStates,
      seedIssue: (row) => {
        const issueId = id();
        return db
          .insert(sqlite.issues)
          .values({
            id: issueId,
            organisationId: data.org,
            projectId: row.project === "other" ? data.other : web,
            number: row.number,
            identifier: `${row.project === "other" ? "OPS" : "WEB"}-${row.number}`,
            ...issueTextValues({ title: `Issue ${row.number}`, summary: "Example summary" }),
            type: row.type ?? "issue",
            stateId: row.stateId,
            parentId: row.parentId ?? null,
            estimate: row.estimate ?? null,
            readyForAgents: row.readyForAgents ?? false,
            createdById: data.people.admin,
          })
          .pipe(Effect.map(() => issueId));
      },
      seedDocument: (issueId, reference) => {
        const documentId = id();
        return Effect.gen(function* () {
          yield* insertIssueDocumentsSqlite(db, {
            id: documentId,
            organisationId: data.org,
            issueId,
            originalProjectId: web,
            reference,
            type: "general",
            authorId: data.people.admin,
          });
          yield* db.insert(sqlite.documentRevisions).values({
            organisationId: data.org,
            documentId,
            number: 1,
            title: "Launch brief",
            content: "Approve the launch.",
            authorId: data.people.admin,
          });
        });
      },
      setApprovalTypes: (types) =>
        db
          .update(sqlite.projects)
          .set({ requiredHumanApprovalTypes: [...types] })
          .where(eq(sqlite.projects.id, web))
          .pipe(Effect.asVoid),
      replace: (member, input) => replaceWorkflowSqlite(activity, member, "WEB", input),
      failingReplace: (member, input) =>
        activity.withIssueActivity((tx, append) =>
          replaceWorkflowWith(auditFailure(workflowSqlite(tx, append)), member, "WEB", input),
        ),
      remove: (member, stateId, input) =>
        deleteStateSqlite(activity, member, "WEB", stateId, input),
      failingRemove: (member, stateId, input) =>
        activity.withIssueActivity((tx, append) =>
          deleteStateWith(auditFailure(workflowSqlite(tx, append)), member, "WEB", stateId, input),
        ),
      preview: (member, scale) => previewEstimatesSqlite(db, member, "WEB", scale),
      changeScale: (member, input) => changeEstimateScaleSqlite(activity, member, "WEB", input),
      stateRows: () =>
        db
          .select({
            id: sqlite.states.id,
            name: sqlite.states.name,
            type: sqlite.states.type,
            position: sqlite.states.position,
            isDefault: sqlite.states.isDefault,
          })
          .from(sqlite.states)
          .where(and(eq(sqlite.states.organisationId, data.org), eq(sqlite.states.projectId, web)))
          .orderBy(sqlite.states.position),
      project: () =>
        db
          .select({
            version: sqlite.projects.version,
            defaultStateId: sqlite.projects.defaultStateId,
          })
          .from(sqlite.projects)
          .where(eq(sqlite.projects.id, web))
          .pipe(Effect.map(([row]) => row!)),
      issue: (issueId) =>
        db
          .select({
            stateId: sqlite.issues.stateId,
            version: sqlite.issues.version,
            readyForAgents: sqlite.issues.readyForAgents,
            estimate: sqlite.issues.estimate,
          })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, issueId))
          .pipe(Effect.map(([row]) => row!)),
      activity: (issueId) =>
        db
          .select({ kind: sqlite.issueActivity.kind })
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.issueId, issueId))
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.kind)))),
      audits: () =>
        db
          .select({ action: sqlite.auditLogs.action })
          .from(sqlite.auditLogs)
          .where(
            and(
              eq(sqlite.auditLogs.organisationId, data.org),
              eq(sqlite.auditLogs.entityType, "IssueWorkflow"),
            ),
          )
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.action)))),
      events: (issueId) =>
        Effect.sync(() =>
          published
            .filter((change) => change.issueId === issueId)
            .map(({ action, stateId }) => ({ action, stateId })),
        ),
    } satisfies Backend;
  });
}

function postgresBackend(db: (typeof Database)["Service"], notified: Notice[]) {
  return Effect.gen(function* () {
    const { data, members } = yield* seedPostgres(db);
    const web = data.web;
    return {
      members,
      states: data.states,
      web,
      renameIssue: (member, issueId) =>
        editIssue(member, issueId, { version: 1, title: "Renamed issue" }).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      otherStates: data.otherStates,
      seedIssue: (row) => {
        const issueId = id();
        return db
          .insert(postgres.issues)
          .values({
            id: issueId,
            organisationId: data.org,
            projectId: row.project === "other" ? data.other : web,
            number: row.number,
            identifier: `${row.project === "other" ? "OPS" : "WEB"}-${row.number}`,
            title: `Issue ${row.number}`,
            summary: "Example summary",
            type: row.type ?? "issue",
            stateId: row.stateId,
            parentId: row.parentId ?? null,
            estimate: row.estimate ?? null,
            readyForAgents: row.readyForAgents ?? false,
            createdById: data.people.admin,
          })
          .pipe(Effect.map(() => issueId));
      },
      seedDocument: (issueId, reference) => {
        const documentId = id();
        return Effect.gen(function* () {
          yield* insertIssueDocumentsPostgres(db, {
            id: documentId,
            organisationId: data.org,
            issueId,
            originalProjectId: web,
            reference,
            type: "general",
            authorId: data.people.admin,
          });
          yield* db.insert(postgres.documentRevisions).values({
            organisationId: data.org,
            documentId,
            number: 1,
            title: "Launch brief",
            content: "Approve the launch.",
            authorId: data.people.admin,
          });
        });
      },
      setApprovalTypes: (types) =>
        db
          .update(postgres.projects)
          .set({ requiredHumanApprovalTypes: [...types] })
          .where(eq(postgres.projects.id, web))
          .pipe(Effect.asVoid),
      replace: (member, input) =>
        replaceWorkflow(member, "WEB", input).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      failingReplace: (member, input) =>
        db.transaction((tx) =>
          replaceWorkflowWith(auditFailure(workflowPostgres(tx)), member, "WEB", input),
        ),
      remove: (member, stateId, input) =>
        deleteState(member, "WEB", stateId, input).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      failingRemove: (member, stateId, input) =>
        db.transaction((tx) =>
          deleteStateWith(auditFailure(workflowPostgres(tx)), member, "WEB", stateId, input),
        ),
      preview: (member, scale) =>
        previewEstimates(member, "WEB", scale).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      changeScale: (member, input) =>
        changeEstimateScale(member, "WEB", input).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
        ),
      stateRows: () =>
        db
          .select({
            id: postgres.states.id,
            name: postgres.states.name,
            type: postgres.states.type,
            position: postgres.states.position,
            isDefault: postgres.states.isDefault,
          })
          .from(postgres.states)
          .where(
            and(eq(postgres.states.organisationId, data.org), eq(postgres.states.projectId, web)),
          )
          .orderBy(postgres.states.position),
      project: () =>
        db
          .select({
            version: postgres.projects.version,
            defaultStateId: postgres.projects.defaultStateId,
          })
          .from(postgres.projects)
          .where(eq(postgres.projects.id, web))
          .pipe(Effect.map(([row]) => row!)),
      issue: (issueId) =>
        db
          .select({
            stateId: postgres.issues.stateId,
            version: postgres.issues.version,
            readyForAgents: postgres.issues.readyForAgents,
            estimate: postgres.issues.estimate,
          })
          .from(postgres.issues)
          .where(eq(postgres.issues.id, issueId))
          .pipe(Effect.map(([row]) => row!)),
      activity: (issueId) =>
        db
          .select({ kind: postgres.issueActivity.kind })
          .from(postgres.issueActivity)
          .where(eq(postgres.issueActivity.issueId, issueId))
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.kind)))),
      audits: () =>
        db
          .select({ action: postgres.auditLogs.action })
          .from(postgres.auditLogs)
          .where(
            and(
              eq(postgres.auditLogs.organisationId, data.org),
              eq(postgres.auditLogs.entityType, "IssueWorkflow"),
            ),
          )
          .pipe(Effect.map((rows) => sorted(rows.map((row) => row.action)))),
      events: (issueId) =>
        // Notifications arrive after the commit that sent them, on a connection of their own.
        Effect.promise(async () => {
          await Bun.sleep(150);
          return notified
            .filter((change) => change.issueId === issueId)
            .map(({ action }) => ({ action, stateId: null }));
        }),
    } satisfies Backend;
  });
}

/** The workflow cases that both engines must answer the same way. */
function cases(run: (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>) {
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
        const outerTracker = yield* b.seedIssue({
          number: 1,
          project: "other",
          stateId: b.otherStates.todo,
          type: "tracker",
        });
        yield* b.seedIssue({ number: 3, stateId: states.waiting, parentId: outerTracker });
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
        expect(yield* b.issue(outerTracker)).toMatchObject({
          stateId: b.otherStates.doing,
          version: 2,
        });
        expect(yield* b.activity(child)).toEqual(["issue.changed"]);
        expect(yield* b.activity(tracker)).toEqual(["issue.state-derived"]);
        expect((yield* b.events(child)).map(({ action }) => action)).toEqual(["issueUpdated"]);
        expect((yield* b.events(tracker)).map(({ action }) => action)).toEqual(["issueUpdated"]);
        expect(yield* b.audits()).toEqual(["issueWorkflowStateDeleted"]);
        expect((yield* b.stateRows()).map(({ id }) => id)).not.toContain(states.waiting);

        const staleTracker = yield* b.seedIssue({
          number: 2,
          project: "other",
          stateId: b.otherStates.todo,
          type: "tracker",
        });
        const alreadyMoved = yield* b.seedIssue({
          number: 4,
          stateId: states.doing,
          parentId: staleTracker,
        });
        yield* b.renameIssue(admin, alreadyMoved);
        expect(yield* b.issue(staleTracker)).toMatchObject({
          stateId: b.otherStates.doing,
          version: 2,
        });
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
  cases((use) => withSqlite((db, path) => Effect.flatMap(sqliteBackend(db, path), use)));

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

  cases((use) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) => Effect.flatMap(postgresBackend(db, notified), use)).pipe(
        Effect.provide(databaseLayer(database!.url)),
      ),
    ),
  );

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
