import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core/errors";
import { Effect } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import type { SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { editProject } from "../src/project-updates";
import { assignProject, createProject } from "../src/projects";
import * as postgres from "../src/schema";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { takeIssueNumberPostgres } from "../src/stores/project-operations/postgres";
import { takeIssueNumberSqlite } from "../src/stores/project-operations/sqlite";
import type { ProjectWriteStore } from "../src/stores/project-writes/contract";
import { createProjectWith, editProjectWith } from "../src/stores/project-writes/policy";
import { projectWritesPostgres } from "../src/stores/project-writes/postgres";
import {
  assignProjectSqlite,
  createProjectSqlite,
  editProjectSqlite,
  projectWritesSqlite,
} from "../src/stores/project-writes/sqlite";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isIssueChange } from "./issue-channel";
import { withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type Payload = Parameters<typeof createProject>[1];
type Assignment = Parameters<typeof assignProject>[2];
type Edit = Parameters<typeof editProject>[2];

type ProjectView = {
  readonly id: string;
  readonly key: string;
  readonly name: string;
  readonly leadId: string;
  readonly initiativeId: string | null;
  readonly version: number;
  readonly archived: boolean;
  readonly defaultStateId: string;
  readonly requiredHumanApprovalTypes: readonly string[];
};
type ProjectSnapshot = {
  readonly id: string;
  readonly name: string;
  readonly leadId: string;
  readonly initiativeId: string | null;
  readonly version: number;
  readonly archivedAt: Date | null;
  readonly requiredHumanApprovalTypes: readonly string[];
};
type StateRow = {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly position: number;
  readonly isDefault: boolean;
};
type Readiness = { readonly ready: boolean; readonly version: number };
type Backend = {
  readonly setup: () => Effect.Effect<void, unknown>;
  readonly create: (actor: string, payload: Payload) => Effect.Effect<ProjectView, unknown>;
  readonly createThenFail: (actor: string, payload: Payload) => Effect.Effect<unknown, unknown>;
  readonly assign: (
    actor: string,
    reference: string,
    payload: Assignment,
  ) => Effect.Effect<ProjectView, unknown>;
  readonly edit: (
    actor: string,
    reference: string,
    data: Edit,
  ) => Effect.Effect<ProjectView, unknown>;
  readonly editThenFail: (
    actor: string,
    reference: string,
    data: Edit,
  ) => Effect.Effect<unknown, unknown>;
  readonly project: (key: string) => Effect.Effect<ProjectSnapshot | undefined, unknown>;
  readonly states: (projectId: string) => Effect.Effect<StateRow[], unknown>;
  readonly audits: () => Effect.Effect<{ readonly action: string }[], unknown>;
  readonly seedReadyIssue: (projectId: string, stateId: string) => Effect.Effect<void, unknown>;
  readonly readiness: () => Effect.Effect<Readiness, unknown>;
  readonly readyChanges: () => Effect.Effect<number, unknown>;
  readonly checkVersionWrites: (projectId: string) => Effect.Effect<void, unknown>;
  readonly checkReferenceBoundary: () => Effect.Effect<void, unknown>;
};
type Harness = (use: (backend: Backend) => Effect.Effect<void, unknown>) => Promise<void>;

const id = (n: number) =>
  `00000000-0000-4000-8000-${(0xc00000 + n).toString(16).padStart(12, "0")}`;

const ids = {
  org: id(1),
  foreignOrg: id(2),
  owner: id(3),
  lead: id(4),
  editor: id(5),
  captain: id(6),
  inactive: id(7),
  foreign: id(8),
  planned: id(20),
  completed: id(21),
  archived: id(22),
  runbook: id(30),
  issue: id(40),
  specDoc: id(41),
};

const stateNames = {
  triage: "Triage",
  backlog: "Backlog",
  unstarted: "Todo",
  started: "In progress",
  completed: "Done",
  canceled: "Cancelled",
  duplicate: "Duplicate",
};

const reviewAction = "projectReviewRequirementsUpdated";
const reviewAudits = (rows: readonly { readonly action: string }[]) =>
  rows.filter(({ action }) => action === reviewAction).length;
const rolledBack = () => new Error("rolled back");
const refusedWith =
  (expected: Record<string, unknown>) => (effect: Effect.Effect<unknown, unknown>) =>
    Effect.map(Effect.flip(effect), (error) => {
      expect(error).toMatchObject(expected);
    });

function cases(harness: Harness) {
  test("creates a project with its default states and refuses a duplicate key", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const created = yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        expect(created).toMatchObject({
          key: "WEB",
          name: "Web",
          leadId: ids.owner,
          leadName: "Owner",
          leadAvailable: true,
          version: 1,
          archived: false,
          initiativeId: null,
          requiredHumanApprovalTypes: [],
        });
        const states = yield* backend.states(created.id);
        expect(states).toHaveLength(7);
        expect(Object.fromEntries(states.map(({ type, name }) => [type, name]))).toEqual(
          stateNames,
        );
        expect(states.filter(({ isDefault }) => isDefault)).toEqual([
          expect.objectContaining({ id: created.defaultStateId, type: "backlog" }),
        ]);
        expect(states.every(({ position }) => position === 0)).toBe(true);
        yield* refusedWith({ status: 409, detail: "A project already uses that key." })(
          backend.create(ids.owner, { key: "WEB", name: "Again" }),
        );
        expect(yield* backend.states(created.id)).toHaveLength(7);
        expect((yield* backend.project("WEB"))?.name).toBe("Web");
      }),
    ));

  test("refuses leads who are foreign, inactive, an agent or unknown, and agent-set rules", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        for (const leadId of [ids.foreign, ids.inactive, ids.captain, id(99)].flatMap((id) => [
          id,
          id.toUpperCase(),
        ]))
          yield* refusedWith({ status: 400, detail: "Project lead must be an active member." })(
            backend.create(ids.owner, { key: "LEAD", name: "Lead", leadId }),
          );
        expect(yield* backend.project("LEAD")).toBeUndefined();
        yield* refusedWith({ status: 403, detail: "A person must set human approval rules." })(
          backend.create(ids.captain, {
            key: "AGT",
            name: "Agent",
            leadId: ids.lead,
            requiredHumanApprovalTypes: ["spec"],
          }),
        );
        yield* refusedWith({
          status: 403,
          detail: "Project initiative changes require a human member.",
        })(
          backend.create(ids.captain, {
            key: "AGT",
            name: "Agent",
            leadId: ids.lead,
            initiativeId: ids.planned,
          }),
        );
        expect(yield* backend.project("AGT")).toBeUndefined();
      }),
    ));

  test("validates dates, initiatives and approval types, canonicalising UUIDs", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* refusedWith({
          status: 400,
          detail: "The project target date must be on or after its start date.",
        })(
          backend.create(ids.owner, {
            key: "DATE",
            name: "Dates",
            startDate: "2026-12-10",
            targetDate: "2026-12-01",
          }),
        );
        for (const initiativeId of [ids.completed, ids.archived, id(98)])
          yield* refusedWith({ status: 400, detail: "Select an active or planned initiative." })(
            backend.create(ids.owner, { key: "INI", name: "Initiative", initiativeId }),
          );
        yield* refusedWith({
          status: 400,
          detail: "Choose active document types in this organisation.",
        })(
          backend.create(ids.owner, {
            key: "TYPE",
            name: "Types",
            requiredHumanApprovalTypes: [id(97)],
          }),
        );
        const created = yield* backend.create(ids.owner, {
          key: "CANON",
          name: "Canonical",
          leadId: ids.lead.toUpperCase(),
          initiativeId: ids.planned.toUpperCase(),
          requiredHumanApprovalTypes: [ids.runbook.toUpperCase()],
        });
        expect(created).toMatchObject({
          leadId: ids.lead,
          leadName: "Lead",
          leadAvailable: true,
          initiativeId: ids.planned,
          requiredHumanApprovalTypes: [ids.runbook],
        });
      }),
    ));

  test("writes review requirements and their audit with the project, and rolls both back", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.create(ids.owner, {
          key: "WEB",
          name: "Web",
          reviewRequirements: { spec: [{ model: "Example Reviewer" }] },
        });
        expect(reviewAudits(yield* backend.audits())).toBe(1);
        const before = yield* backend.audits();
        expect(
          yield* Effect.flip(
            backend.createThenFail(ids.owner, {
              key: "RBK",
              name: "Rolled back",
              reviewRequirements: { design: [{ model: "Another Reviewer" }] },
            }),
          ),
        ).toBeInstanceOf(Error);
        expect(yield* backend.project("RBK")).toBeUndefined();
        expect(yield* backend.audits()).toEqual(before);
      }),
    ));

  test("assigns an initiative, bumps the version and clears it", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const created = yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        expect(
          yield* backend.assign(ids.owner, "WEB", { initiativeId: ids.planned, version: 1 }),
        ).toMatchObject({ initiativeId: ids.planned, version: 2 });
        expect(
          yield* backend.assign(ids.owner, created.id, { initiativeId: null, version: 2 }),
        ).toMatchObject({ initiativeId: null, version: 3 });
      }),
    ));

  test("guards both versioned writes by tenant, project id and stored version", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const created = yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        yield* backend.checkVersionWrites(created.id);
        expect(yield* backend.project("WEB")).toMatchObject({
          name: "Updated",
          initiativeId: null,
          version: 3,
        });
      }),
    ));

  test("preserves the stores' project key versus UUID write boundaries", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        yield* backend.checkReferenceBoundary();
        expect(yield* backend.project("WEB")).toMatchObject({ name: "Web" });
      }),
    ));

  test("refuses assignments that are stale, archived, unauthorised or unknown", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        yield* refusedWith({
          status: 409,
          detail: "The project version is stale.",
          currentVersion: 1,
        })(backend.assign(ids.owner, "WEB", { initiativeId: ids.planned, version: 4 }));
        yield* refusedWith({
          status: 403,
          detail: "Project assignment requires the project lead or an organisation admin.",
        })(backend.assign(ids.editor, "WEB", { initiativeId: ids.planned, version: 1 }));
        yield* refusedWith({
          status: 403,
          detail: "Project initiative changes require a human member.",
        })(backend.assign(ids.captain, "WEB", { initiativeId: ids.planned, version: 1 }));
        yield* refusedWith({ status: 404, detail: "Project not found." })(
          backend.assign(ids.owner, id(96), { initiativeId: ids.planned, version: 1 }),
        );
        yield* backend.edit(ids.owner, "WEB", { archived: true, version: 1 });
        yield* refusedWith({ status: 409, detail: "Unarchive the project before editing." })(
          backend.assign(ids.owner, "WEB", { initiativeId: ids.planned, version: 2 }),
        );
      }),
    ));

  test("edits fields as the lead, with fixed keys, current versions and lead checks", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.create(ids.lead, { key: "WEB", name: "Web", leadId: ids.lead });
        expect(
          yield* backend.edit(ids.lead, "WEB", { fields: { name: "Web app", version: 1 } }),
        ).toMatchObject({ name: "Web app", version: 2 });
        yield* refusedWith({
          status: 409,
          detail: "The project version is stale.",
          currentVersion: 2,
        })(backend.edit(ids.lead, "WEB", { version: 1, fields: { name: "Old" } }));
        yield* refusedWith({ status: 409, detail: "Project keys remain fixed after creation." })(
          backend.edit(ids.lead, "WEB", { fields: { name: "Web app", key: "NEW", version: 2 } }),
        );
        yield* refusedWith({
          status: 403,
          detail: "Project changes require the project lead or an organisation admin.",
        })(backend.edit(ids.editor, "WEB", { fields: { name: "Nope", version: 2 } }));
        yield* refusedWith({ status: 400, detail: "Supply project changes." })(
          backend.edit(ids.lead, "WEB", {}),
        );
        yield* refusedWith({ status: 400, detail: "Supply the current project version." })(
          backend.edit(ids.lead, "WEB", {
            fields: { name: "Web app", reviewRequirements: { spec: [] } },
          }),
        );
        for (const leadId of [ids.foreign, ids.inactive, ids.captain, id(99)].flatMap((id) => [
          id,
          id.toUpperCase(),
        ]))
          yield* refusedWith({
            status: 400,
            detail: "The project lead must be an active organisation member.",
          })(backend.edit(ids.lead, "WEB", { fields: { name: "Web app", leadId, version: 2 } }));
        expect(
          yield* backend.edit(ids.owner, "WEB", { fields: { name: "Admin rename", version: 2 } }),
        ).toMatchObject({ name: "Admin rename", version: 3, leadId: ids.lead });
        expect(
          yield* backend.edit(ids.owner, "WEB", {
            fields: { name: "Admin rename", leadId: ids.editor.toUpperCase(), version: 3 },
          }),
        ).toMatchObject({
          version: 4,
          leadId: ids.editor,
          leadName: "Editor",
          leadAvailable: true,
        });
      }),
    ));

  test("archives idempotently and refuses edits while archived", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        expect(yield* backend.edit(ids.owner, "WEB", { archived: true, version: 1 })).toMatchObject(
          { archived: true, version: 2 },
        );
        expect(yield* backend.edit(ids.owner, "WEB", { archived: true, version: 2 })).toMatchObject(
          { archived: true, version: 2 },
        );
        yield* refusedWith({ status: 409, detail: "Unarchive the project before editing." })(
          backend.edit(ids.owner, "WEB", { fields: { name: "Nope", version: 2 } }),
        );
        expect(
          yield* backend.edit(ids.owner, "WEB", { archived: false, version: 2 }),
        ).toMatchObject({ archived: false, version: 3 });
        expect(
          yield* backend.edit(ids.owner, "WEB", { archived: false, version: 3 }),
        ).toMatchObject({ archived: false, version: 3 });
      }),
    ));

  test("rolls back settings, readiness and audit together, then clears readiness on success", () =>
    harness((backend) =>
      Effect.gen(function* () {
        yield* backend.setup();
        const created = yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        yield* backend.seedReadyIssue(created.id, created.defaultStateId);
        const readiness = yield* backend.readiness();
        const changes = yield* backend.readyChanges();
        const audits = yield* backend.audits();
        expect(readiness).toEqual({ ready: true, version: 1 });
        const rules = {
          version: 1,
          fields: {
            name: "Web",
            requiredHumanApprovalTypes: ["spec"],
            reviewRequirements: { spec: [{ model: "Example Reviewer" }] },
          },
        };
        expect(yield* Effect.flip(backend.editThenFail(ids.owner, "WEB", rules))).toBeInstanceOf(
          Error,
        );
        expect(yield* backend.readiness()).toEqual(readiness);
        expect(yield* backend.readyChanges()).toBe(changes);
        expect(yield* backend.audits()).toEqual(audits);
        expect(yield* backend.project("WEB")).toMatchObject({
          version: 1,
          requiredHumanApprovalTypes: [],
        });
        expect(yield* backend.edit(ids.owner, "WEB", rules)).toMatchObject({
          version: 2,
          requiredHumanApprovalTypes: ["spec"],
        });
        expect(yield* backend.readiness()).toEqual({ ready: false, version: 2 });
        expect(yield* backend.readyChanges()).toBe(changes + 1);
        expect(reviewAudits(yield* backend.audits())).toBe(1);
      }),
    ));
}

describe("SQLite project writes", () => {
  cases((use) => withSqlite((db) => use(sqliteBackend(db))));

  test("publishes a cleared readiness change once after commit, and nothing on rollback", async () => {
    const published: string[] = [];
    await withSqlite((db) =>
      Effect.gen(function* () {
        const backend = sqliteBackend(db, published);
        yield* backend.setup();
        const created = yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        yield* backend.seedReadyIssue(created.id, created.defaultStateId);
        yield* Effect.flip(
          backend.editThenFail(ids.owner, "WEB", {
            version: 1,
            fields: { name: "Web", requiredHumanApprovalTypes: ["spec"] },
          }),
        );
        expect(published.map((payload) => JSON.parse(payload))).toMatchObject([
          { identifier: "WEB-1", action: "issueCreated" },
        ]);
        yield* backend.edit(ids.owner, "WEB", {
          version: 1,
          fields: { name: "Web", requiredHumanApprovalTypes: ["spec"] },
        });
      }),
    );
    expect(published.map((payload) => JSON.parse(payload))).toMatchObject([
      { identifier: "WEB-1", action: "issueCreated" },
      { issueId: ids.issue, identifier: "WEB-2", action: "issueUpdated", version: 2 },
    ]);
  });

  test("writes each default state name with its comparison key", async () => {
    await withSqlite((db) =>
      Effect.gen(function* () {
        const backend = sqliteBackend(db);
        yield* backend.setup();
        const created = yield* backend.create(ids.owner, { key: "WEB", name: "Web" });
        const rows = yield* db
          .select({ name: sqlite.states.name, nameKey: sqlite.states.nameKey })
          .from(sqlite.states)
          .where(eq(sqlite.states.projectId, created.id));
        expect(rows).toHaveLength(7);
        for (const { name, nameKey } of rows) expect(nameKey).toBe(name.toLowerCase());
      }),
    );
  });
});

describe.skipIf(!testDatabase)("PostgreSQL project writes", () => {
  cases(async (use) => {
    const database = await isolatedDatabase("project_writes_store");
    try {
      await Effect.runPromise(
        Effect.flatMap(Database, (db) => use(postgresBackend(db))).pipe(
          Effect.provide(databaseLayer(database.url)),
        ),
      );
    } finally {
      await database.drop();
    }
  });
});

function checkVersionWrites(store: ProjectWriteStore, projectId: string) {
  return Effect.gen(function* () {
    for (const [organisationId, targetId, version] of [
      [ids.foreignOrg, projectId, 1],
      [ids.org, id(99), 1],
      [ids.org, projectId, 2],
    ] as const) {
      expect(
        yield* store.updateProject(organisationId, targetId, version, { name: "Wrong" }),
      ).toBeUndefined();
      expect(
        yield* store.assignProject(organisationId, targetId, version, ids.planned),
      ).toBeUndefined();
    }
    const updated = yield* store.updateProject(ids.org.toUpperCase(), projectId.toUpperCase(), 1, {
      name: "Updated",
    });
    expect(updated).toMatchObject({ id: projectId, name: "Updated", version: 2 });
    expect(updated?.updatedAt).toBeInstanceOf(Date);
    const assigned = yield* store.assignProject(
      ids.org.toUpperCase(),
      projectId.toUpperCase(),
      2,
      null,
    );
    expect(assigned).toMatchObject({
      id: projectId,
      name: "Updated",
      leadId: ids.owner,
      initiativeId: null,
      version: 3,
    });
    expect(assigned?.updatedAt).toBeInstanceOf(Date);
  });
}

function sqliteBackend(db: SqliteDatabase, published: string[] = []): Backend {
  const publish = (payload: string) =>
    Effect.sync(() => {
      if (isIssueChange(payload)) published.push(payload);
    });
  const activity = sqliteIssueActivity(db, publish);
  const member = (id: string) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, id))
      .pipe(Effect.map(([row]) => row!));
  return {
    checkReferenceBoundary: () =>
      activity.withIssueActivity((tx, append) =>
        Effect.gen(function* () {
          const store = projectWritesSqlite(tx, append, activity.publishAccessChanged);
          expect(yield* store.updateProject(ids.org, "WEB", 1, { name: "Wrong" })).toBeUndefined();
          expect(yield* store.assignProject(ids.org, "WEB", 1, ids.planned)).toBeUndefined();
        }),
      ),
    checkVersionWrites: (projectId) =>
      activity.withIssueActivity((tx, append) =>
        checkVersionWrites(
          projectWritesSqlite(tx, append, activity.publishAccessChanged),
          projectId,
        ),
      ),
    setup: () =>
      Effect.gen(function* () {
        yield* db.insert(sqlite.organisations).values([
          { id: ids.org, provider: "dev", externalId: "project-writes" },
          { id: ids.foreignOrg, provider: "dev", externalId: "project-writes-foreign" },
        ]);
        yield* db.insert(sqlite.users).values([
          {
            id: ids.owner,
            organisationId: ids.org,
            subject: "owner",
            displayName: "Owner",
            role: "admin",
          },
          { id: ids.lead, organisationId: ids.org, subject: "lead", displayName: "Lead" },
          { id: ids.editor, organisationId: ids.org, subject: "editor", displayName: "Editor" },
          {
            id: ids.inactive,
            organisationId: ids.org,
            subject: "inactive",
            displayName: "Inactive",
            active: false,
          },
          {
            id: ids.captain,
            organisationId: ids.org,
            subject: "captain",
            ...agentNameValues({ name: "Pioneer" }),
            agentRank: "captain",
            agentFleet: "alpha",
            agentModel: "example-model",
            agentIrcNick: "Pioneer",
            username: "Pioneer",
            registeredById: ids.owner,
          },
          {
            id: ids.foreign,
            organisationId: ids.foreignOrg,
            subject: "foreign",
            displayName: "Foreign",
          },
        ]);
        yield* db.insert(sqlite.initiatives).values([
          {
            id: ids.planned,
            organisationId: ids.org,
            name: "Planned",
            ownerId: ids.owner,
            status: "planned",
          },
          {
            id: ids.completed,
            organisationId: ids.org,
            name: "Done",
            ownerId: ids.owner,
            status: "completed",
          },
          {
            id: ids.archived,
            organisationId: ids.org,
            name: "Old",
            ownerId: ids.owner,
            status: "active",
            archived: true,
          },
        ]);
        yield* db.insert(sqlite.projectDocumentTypes).values({
          id: ids.runbook,
          organisationId: ids.org,
          ...workflowStateNameValues({ name: "Runbook" }),
        });
      }),
    create: (actor, payload) =>
      Effect.flatMap(member(actor), (row) => createProjectSqlite(activity, row, payload)),
    createThenFail: (actor, payload) =>
      Effect.flatMap(member(actor), (row) =>
        activity.withIssueActivity((tx, append) =>
          Effect.andThen(
            createProjectWith(
              projectWritesSqlite(tx, append, () => Effect.void),
              row,
              payload,
            ),
            Effect.fail(rolledBack()),
          ),
        ),
      ),
    assign: (actor, reference, payload) =>
      Effect.flatMap(member(actor), (row) =>
        assignProjectSqlite(activity, row, reference, payload),
      ),
    edit: (actor, reference, data) =>
      Effect.flatMap(member(actor), (row) => editProjectSqlite(activity, row, reference, data)),
    editThenFail: (actor, reference, data) =>
      Effect.flatMap(member(actor), (row) =>
        activity.withIssueActivity((tx, append) =>
          Effect.andThen(
            editProjectWith(
              projectWritesSqlite(tx, append, () => Effect.void),
              row,
              reference,
              data,
            ),
            Effect.fail(rolledBack()),
          ),
        ),
      ),
    project: (key) =>
      db
        .select()
        .from(sqlite.projects)
        .where(and(eq(sqlite.projects.organisationId, ids.org), eq(sqlite.projects.key, key)))
        .pipe(Effect.map(([row]) => row)),
    states: (projectId) =>
      db.select().from(sqlite.states).where(eq(sqlite.states.projectId, projectId)),
    audits: () => db.select({ action: sqlite.auditLogs.action }).from(sqlite.auditLogs),
    seedReadyIssue: (projectId, stateId) =>
      Effect.gen(function* () {
        const [counter] = yield* takeIssueNumberSqlite(db, ids.org, projectId);
        const number = counter!.nextIssueNumber - 1;
        yield* db.insert(sqlite.issues).values({
          id: ids.issue,
          organisationId: ids.org,
          projectId,
          number,
          identifier: `WEB-${number}`,
          ...issueTextValues({ title: "Login", summary: "Login work" }),
          stateId,
          createdById: ids.owner,
          readyForAgents: true,
        });
        yield* insertIssueDocumentsSqlite(db, {
          id: ids.specDoc,
          organisationId: ids.org,
          issueId: ids.issue,
          originalProjectId: projectId,
          reference: "WEB-DOC-1",
          type: "spec",
          documentTypeId: null,
          authorId: ids.owner,
          archivedAt: null,
        });
        yield* db.insert(sqlite.documentRevisions).values({
          organisationId: ids.org,
          documentId: ids.specDoc,
          number: 1,
          title: "Spec",
          content: "Spec body",
          authorId: ids.owner,
        });
      }),
    readiness: () =>
      db
        .select({ ready: sqlite.issues.readyForAgents, version: sqlite.issues.version })
        .from(sqlite.issues)
        .where(eq(sqlite.issues.id, ids.issue))
        .pipe(Effect.map(([row]) => row!)),
    readyChanges: () =>
      db
        .select({ kind: sqlite.issueActivity.kind, data: sqlite.issueActivity.data })
        .from(sqlite.issueActivity)
        .where(eq(sqlite.issueActivity.issueId, ids.issue))
        .pipe(
          Effect.map(
            (rows) =>
              rows.filter(
                (row) =>
                  row.kind === "issue.changed" &&
                  Array.isArray(row.data.fields) &&
                  row.data.fields.includes("readyForAgents"),
              ).length,
          ),
        ),
  };
}

function postgresBackend(db: PgDb): Backend {
  const member = (id: string) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, id))
      .pipe(Effect.map(([row]) => row!));
  const served = <A>(work: Effect.Effect<A, unknown, SelectedDatabase>) =>
    work.pipe(Effect.provideService(SelectedDatabase, { backend: "postgres", db }));
  return {
    checkReferenceBoundary: () =>
      Effect.gen(function* () {
        const store = projectWritesPostgres(db);
        expect(yield* store.assignProject(ids.org, "web", 1, ids.planned)).toMatchObject({
          initiativeId: ids.planned,
          version: 2,
        });
        expect(
          yield* Effect.flip(store.updateProject(ids.org, "WEB", 2, { name: "Wrong" })),
        ).toBeInstanceOf(EffectDrizzleQueryError);
      }),
    checkVersionWrites: (projectId) =>
      db.transaction((tx) => checkVersionWrites(projectWritesPostgres(tx), projectId)),
    setup: () =>
      Effect.gen(function* () {
        yield* db.insert(postgres.organisations).values([
          { id: ids.org, provider: "dev", externalId: "project-writes" },
          { id: ids.foreignOrg, provider: "dev", externalId: "project-writes-foreign" },
        ]);
        yield* db.insert(postgres.users).values([
          {
            id: ids.owner,
            organisationId: ids.org,
            subject: "owner",
            displayName: "Owner",
            role: "admin",
          },
          { id: ids.lead, organisationId: ids.org, subject: "lead", displayName: "Lead" },
          { id: ids.editor, organisationId: ids.org, subject: "editor", displayName: "Editor" },
          {
            id: ids.inactive,
            organisationId: ids.org,
            subject: "inactive",
            displayName: "Inactive",
            active: false,
          },
          {
            id: ids.captain,
            organisationId: ids.org,
            subject: "captain",
            ...agentNameValues({ name: "Pioneer" }),
            agentRank: "captain",
            agentFleet: "alpha",
            agentModel: "example-model",
            agentIrcNick: "Pioneer",
            username: "Pioneer",
            registeredById: ids.owner,
          },
          {
            id: ids.foreign,
            organisationId: ids.foreignOrg,
            subject: "foreign",
            displayName: "Foreign",
          },
        ]);
        yield* db.insert(postgres.initiatives).values([
          {
            id: ids.planned,
            organisationId: ids.org,
            name: "Planned",
            ownerId: ids.owner,
            status: "planned",
          },
          {
            id: ids.completed,
            organisationId: ids.org,
            name: "Done",
            ownerId: ids.owner,
            status: "completed",
          },
          {
            id: ids.archived,
            organisationId: ids.org,
            name: "Old",
            ownerId: ids.owner,
            status: "active",
            archived: true,
          },
        ]);
        yield* db.insert(postgres.projectDocumentTypes).values({
          id: ids.runbook,
          organisationId: ids.org,
          name: "Runbook",
        });
      }),
    create: (actor, payload) =>
      member(actor).pipe(Effect.flatMap((row) => served(createProject(row, payload)))),
    createThenFail: (actor, payload) =>
      member(actor).pipe(
        Effect.flatMap((row) =>
          db.transaction((tx) =>
            Effect.andThen(
              createProjectWith(projectWritesPostgres(tx), row, payload),
              Effect.fail(rolledBack()),
            ),
          ),
        ),
      ),
    assign: (actor, reference, payload) =>
      member(actor).pipe(Effect.flatMap((row) => served(assignProject(row, reference, payload)))),
    edit: (actor, reference, data) =>
      member(actor).pipe(Effect.flatMap((row) => served(editProject(row, reference, data)))),
    editThenFail: (actor, reference, data) =>
      member(actor).pipe(
        Effect.flatMap((row) =>
          db.transaction((tx) =>
            Effect.andThen(
              editProjectWith(projectWritesPostgres(tx), row, reference, data),
              Effect.fail(rolledBack()),
            ),
          ),
        ),
      ),
    project: (key) =>
      db
        .select()
        .from(postgres.projects)
        .where(and(eq(postgres.projects.organisationId, ids.org), eq(postgres.projects.key, key)))
        .pipe(Effect.map(([row]) => row)),
    states: (projectId) =>
      db.select().from(postgres.states).where(eq(postgres.states.projectId, projectId)),
    audits: () => db.select({ action: postgres.auditLogs.action }).from(postgres.auditLogs),
    seedReadyIssue: (projectId, stateId) =>
      Effect.gen(function* () {
        const [counter] = yield* takeIssueNumberPostgres(db, ids.org, projectId);
        const number = counter!.nextIssueNumber - 1;
        yield* db.insert(postgres.issues).values({
          id: ids.issue,
          organisationId: ids.org,
          projectId,
          number,
          identifier: `WEB-${number}`,
          title: "Login",
          summary: "Login work",
          stateId,
          createdById: ids.owner,
          readyForAgents: true,
        });
        yield* insertIssueDocumentsPostgres(db, {
          id: ids.specDoc,
          organisationId: ids.org,
          issueId: ids.issue,
          originalProjectId: projectId,
          reference: "WEB-DOC-1",
          type: "spec",
          documentTypeId: null,
          authorId: ids.owner,
          archivedAt: null,
        });
        yield* db.insert(postgres.documentRevisions).values({
          organisationId: ids.org,
          documentId: ids.specDoc,
          number: 1,
          title: "Spec",
          content: "Spec body",
          authorId: ids.owner,
        });
      }),
    readiness: () =>
      db
        .select({ ready: postgres.issues.readyForAgents, version: postgres.issues.version })
        .from(postgres.issues)
        .where(eq(postgres.issues.id, ids.issue))
        .pipe(Effect.map(([row]) => row!)),
    readyChanges: () =>
      db
        .select({ kind: postgres.issueActivity.kind, data: postgres.issueActivity.data })
        .from(postgres.issueActivity)
        .where(eq(postgres.issueActivity.issueId, ids.issue))
        .pipe(
          Effect.map(
            (rows) =>
              rows.filter(
                (row) =>
                  row.kind === "issue.changed" &&
                  Array.isArray(row.data.fields) &&
                  row.data.fields.includes("readyForAgents"),
              ).length,
          ),
        ),
  };
}
