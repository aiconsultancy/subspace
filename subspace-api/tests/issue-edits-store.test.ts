import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { Client, type Notification } from "pg";
import { approveDesign, approveDocument, requestDesignChanges } from "../src/decision-constants";
import { Database, databaseLayer } from "../src/db";
import type { SelectedDatabase } from "../src/db/selected";
import { sqliteComparisonKey } from "../src/db/sqlite-lowercase";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { decisionTextValues } from "../src/db/sqlite-decision-text";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import type { Member } from "../src/identity";
import type { EditIssue } from "../src/issue-contract";
import { editIssue, setIssueArchived } from "../src/issues";
import {
  type IssueActivityPublisher,
  sqliteIssueActivity,
} from "../src/stores/issue-activity/sqlite";
import { foreignFleetDetail } from "../src/stores/fleet-ownership/policy";
import { frontendDesignApprovalRequired } from "../src/stores/human-approvals/policy";
import { editIssueSqlite, setIssueArchivedSqlite } from "../src/stores/issue-edits/sqlite";
import * as postgres from "../src/schema";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isIssueChange } from "./issue-channel";
import { isolatedSqliteDatabase } from "./local-sqlite";

// One set of edit and archive scenarios, run against a migrated SQLite file and a migrated
// PostgreSQL database with the same fixture. Both engines must refuse, version, link, publish and
// roll back alike.

type Edit = typeof EditIssue.Type;
type Who = "admin" | "captain" | "foreign";
type Project = "main" | "alpha" | "beta" | "archived" | "gated" | "frontend" | "foreign";
type Step = "backlog" | "todo" | "started" | "done" | "duplicate";
type Named =
  | "subject"
  | "related"
  | "retired"
  | "tracker"
  | "mainChild"
  | "legacy"
  | "archivedChild"
  | "alphaChild"
  | "betaChild"
  | "gated"
  | "frontendIssue"
  | "foreign";

type Fixture = {
  readonly org: string;
  readonly otherOrg: string;
  readonly people: Record<
    "admin" | "captain" | "assignee" | "mentioned" | "inactive" | "foreign",
    string
  >;
  readonly fleets: { readonly alpha: string; readonly beta: string };
  readonly initiatives: { readonly alpha: string; readonly beta: string; readonly loose: string };
  readonly projects: Record<Project, string>;
  readonly states: Record<Project, Record<Step, string>>;
  readonly labels: {
    readonly backend: string;
    readonly retired: string;
    readonly frontend: string;
    readonly foreign: string;
    readonly bulk: readonly string[];
  };
  readonly documents: { readonly gate: string };
  readonly issues: Record<Named, { readonly id: string; readonly identifier: string }>;
};

/** An edit as a caller sees it: the fields the scenarios assert on. */
type Summary = {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly state: string;
  readonly stateId: string;
  readonly readyForAgents: boolean;
  readonly version: number;
  readonly assigneeId: string | null;
  readonly parent: string | null;
  readonly labelIds: readonly string[];
  readonly mentions: readonly string[];
  readonly estimate: number | null;
  readonly priority: number;
};

type Detail = {
  readonly id: string;
  readonly identifier: string;
  readonly title: string;
  readonly summary: string | null;
  readonly description: string | null;
  readonly state: { readonly id: string; readonly type: string };
  readonly readyForAgents: boolean;
  readonly version: number;
  readonly assignee: { readonly userId: string } | null;
  readonly parent: { readonly identifier: string } | null;
  readonly labels: readonly { readonly id: string }[];
  readonly mentions: readonly { readonly userId: string }[];
  readonly estimate: number | null;
  readonly priority: number;
};

type Row = {
  readonly identifier: string;
  readonly version: number;
  readonly title: string;
  readonly stateId: string;
  readonly assigneeId: string | null;
  readonly readyForAgents: boolean;
  readonly archived: boolean;
  readonly parentId: string | null;
};

type Counts = {
  readonly issues: number;
  readonly activity: number;
  readonly audits: number;
  readonly notifications: number;
  readonly labels: number;
  readonly relations: number;
};

type Outcome =
  | { readonly kind: "saved"; readonly summary: Summary }
  | { readonly kind: "refused"; readonly error: unknown };

type Harness = {
  readonly fx: Fixture;
  readonly edit: (who: Who, name: Named, payload: Edit) => Effect.Effect<Summary, unknown>;
  readonly archive: (
    who: Who,
    name: Named,
    archive: boolean,
    version?: number,
  ) => Effect.Effect<Summary, unknown>;
  /** Two edits under the same version, started together. */
  readonly race: (
    who: Who,
    name: Named,
    payloads: readonly [Edit, Edit],
  ) => Effect.Effect<readonly Outcome[], unknown>;
  /** A direct write of the readiness flag, which an edit scenario needs in place first. */
  readonly patch: (
    name: Named,
    values: { readonly readyForAgents: boolean },
  ) => Effect.Effect<void, unknown>;
  /** An accepted approval of the gated issue's document. */
  readonly decideGate: (design?: boolean) => Effect.Effect<void, unknown>;
  readonly rows: () => Effect.Effect<readonly Row[], unknown>;
  readonly row: (name: Named) => Effect.Effect<Row, unknown>;
  readonly counts: () => Effect.Effect<Counts, unknown>;
  readonly edges: () => Effect.Effect<readonly string[], unknown>;
  readonly notices: () => Effect.Effect<readonly string[], unknown>;
  /** The audit actions of one issue, each with its changed fields. */
  readonly audits: (name: Named) => Effect.Effect<readonly string[], unknown>;
  /** The live events published so far, as "identifier action". */
  readonly events: () => Effect.Effect<readonly string[], unknown>;
};

type Body = (h: Harness) => Effect.Effect<void, unknown>;
type Engine = {
  readonly name: string;
  readonly skip: boolean;
  readonly run: (body: Body) => Promise<void>;
};

const id = () => crypto.randomUUID();
const projects: readonly Project[] = [
  "main",
  "alpha",
  "beta",
  "archived",
  "gated",
  "frontend",
  "foreign",
];
const steps: readonly Step[] = ["backlog", "todo", "started", "done", "duplicate"];
const names: readonly Named[] = [
  "subject",
  "related",
  "retired",
  "tracker",
  "mainChild",
  "legacy",
  "archivedChild",
  "alphaChild",
  "betaChild",
  "gated",
  "frontendIssue",
  "foreign",
];

function plan(): Fixture {
  const states = Object.fromEntries(
    projects.map((project) => [project, Object.fromEntries(steps.map((step) => [step, id()]))]),
  ) as Fixture["states"];
  const identifiers: Record<Named, string> = {
    subject: "MAIN-1",
    related: "MAIN-2",
    retired: "MAIN-3",
    tracker: "MAIN-4",
    mainChild: "MAIN-5",
    legacy: "MAIN-6",
    archivedChild: "ARC-1",
    alphaChild: "ALPHA-1",
    betaChild: "BETA-1",
    gated: "GATE-1",
    frontendIssue: "FRONT-1",
    foreign: "FOR-1",
  };
  return {
    org: id(),
    otherOrg: id(),
    people: {
      admin: id(),
      captain: id(),
      assignee: id(),
      mentioned: id(),
      inactive: id(),
      foreign: id(),
    },
    fleets: { alpha: id(), beta: id() },
    initiatives: { alpha: id(), beta: id(), loose: id() },
    projects: Object.fromEntries(projects.map((project) => [project, id()])) as Fixture["projects"],
    states,
    labels: {
      backend: id(),
      retired: id(),
      frontend: id(),
      foreign: id(),
      bulk: Array.from({ length: 98 }, id),
    },
    documents: { gate: id() },
    issues: Object.fromEntries(
      names.map((name) => [name, { id: id(), identifier: identifiers[name] }]),
    ) as Fixture["issues"],
  };
}

/** The fixture rows, shaped for both schemas. Each engine adds its own text keys where it needs them. */
function rows(fx: Fixture) {
  const archivedAt = new Date("2026-11-01T00:00:00.000Z");
  const project = (
    name: Project,
    key: string,
    organisationId: string,
    leadId: string,
    nextIssueNumber: number,
  ) => ({
    id: fx.projects[name],
    organisationId,
    key,
    name: key,
    leadId,
    createdByUserId: leadId,
    defaultStateId: fx.states[name].todo,
    nextIssueNumber,
  });
  const state = (name: Project, step: Step, organisationId: string, projectId: string) => ({
    id: fx.states[name][step],
    organisationId,
    projectId,
    name: step,
    type: {
      backlog: "backlog",
      todo: "unstarted",
      started: "started",
      done: "completed",
      duplicate: "duplicate",
    }[step] as "backlog" | "unstarted" | "started" | "completed" | "duplicate",
    position: { backlog: 0, todo: 1, started: 2, done: 3, duplicate: 4 }[step],
    isDefault: step === "todo",
  });
  const issue = (
    name: Named,
    organisationId: string,
    projectId: string,
    stateId: string,
    createdById: string,
    options: {
      readonly type?: "issue" | "tracker";
      readonly parentId?: string;
      readonly archivedAt?: Date;
    } = {},
  ) => ({
    id: fx.issues[name].id,
    organisationId,
    projectId,
    number: Number(fx.issues[name].identifier.split("-")[1]),
    identifier: fx.issues[name].identifier,
    type: options.type ?? ("issue" as const),
    title: name,
    summary: `${name} summary`,
    stateId,
    createdById,
    parentId: options.parentId ?? null,
    archivedAt: options.archivedAt ?? null,
    archivedById: options.archivedAt ? createdById : null,
  });
  const user = (organisationId: string, userId: string, displayName: string) => ({
    id: userId,
    organisationId,
    subject: `${userId}@example.com`,
    displayName,
  });
  const agent = (userId: string, displayName: string, agentRank: "captain") => ({
    ...user(fx.org, userId, displayName),
    ...agentNameValues({ name: displayName }),
    agentRank,
    agentFleet: "alpha",
    agentFleetId: fx.fleets.alpha,
    agentModel: "example-model",
    registeredById: fx.people.admin,
  });
  const main = fx.states.main;
  const alpha = fx.states.alpha;
  const beta = fx.states.beta;
  const archivedState = fx.states.archived;
  const gatedState = fx.states.gated;
  return {
    organisations: [
      { id: fx.org, provider: "dev" as const, externalId: `issue-edits-${fx.org}` },
      { id: fx.otherOrg, provider: "dev" as const, externalId: `issue-edits-${fx.otherOrg}` },
    ],
    fleets: [
      { id: fx.fleets.alpha, organisationId: fx.org, slug: "alpha", name: "Alpha fleet" },
      { id: fx.fleets.beta, organisationId: fx.org, slug: "beta", name: "Beta fleet" },
    ],
    users: [
      { ...user(fx.org, fx.people.admin, "Ada Admin"), role: "admin" as const },
      agent(fx.people.captain, "Alpha captain", "captain"),
      user(fx.org, fx.people.assignee, "Bea Assignee"),
      user(fx.org, fx.people.mentioned, "Cleo Mentioned"),
      { ...user(fx.org, fx.people.inactive, "Ian Inactive"), active: false },
      user(fx.otherOrg, fx.people.foreign, "Sam Stranger"),
    ],
    initiatives: [
      {
        id: fx.initiatives.alpha,
        organisationId: fx.org,
        name: "Alpha",
        ownerId: fx.people.admin,
        fleetId: fx.fleets.alpha,
        parentId: null,
      },
      {
        id: fx.initiatives.beta,
        organisationId: fx.org,
        name: "Beta",
        ownerId: fx.people.admin,
        fleetId: fx.fleets.beta,
        parentId: null,
      },
      {
        id: fx.initiatives.loose,
        organisationId: fx.org,
        name: "Loose",
        ownerId: fx.people.admin,
        fleetId: null,
        parentId: null,
      },
    ],
    projects: [
      {
        ...project("main", "MAIN", fx.org, fx.people.admin, 7),
        initiativeId: fx.initiatives.loose,
        estimateScale: "fibonacci" as const,
      },
      {
        ...project("alpha", "ALPHA", fx.org, fx.people.admin, 2),
        initiativeId: fx.initiatives.alpha,
        estimateScale: "notUsed" as const,
      },
      {
        ...project("beta", "BETA", fx.org, fx.people.admin, 2),
        initiativeId: fx.initiatives.beta,
        estimateScale: "notUsed" as const,
      },
      {
        ...project("archived", "ARC", fx.org, fx.people.admin, 2),
        initiativeId: fx.initiatives.loose,
        estimateScale: "notUsed" as const,
        archivedAt,
      },
      {
        ...project("gated", "GATE", fx.org, fx.people.admin, 2),
        initiativeId: fx.initiatives.loose,
        estimateScale: "notUsed" as const,
        requiredHumanApprovalTypes: ["general"],
      },
      {
        ...project("frontend", "FRONT", fx.org, fx.people.admin, 2),
        initiativeId: fx.initiatives.loose,
        estimateScale: "notUsed" as const,
        requireFrontendDesignApproval: true,
      },
      {
        ...project("foreign", "FOR", fx.otherOrg, fx.people.foreign, 2),
        initiativeId: null,
        estimateScale: "notUsed" as const,
      },
    ],
    states: projects.flatMap((name) =>
      name === "foreign"
        ? [state(name, "todo", fx.otherOrg, fx.projects[name])]
        : steps.map((step) => state(name, step, fx.org, fx.projects[name])),
    ),
    labels: [
      ...fx.labels.bulk.map((id, index) => ({
        id,
        organisationId: fx.org,
        name: `Bulk ${index}`,
        color: "#2563eb",
        state: "active" as const,
      })),
      {
        id: fx.labels.backend,
        organisationId: fx.org,
        name: "Backend",
        color: "#2563eb",
        state: "active" as const,
      },
      {
        id: fx.labels.retired,
        organisationId: fx.org,
        name: "Retired",
        color: "#2563eb",
        state: "archived" as const,
      },
      {
        id: fx.labels.frontend,
        organisationId: fx.org,
        name: "frontend",
        color: "#2563eb",
        state: "active" as const,
      },
      {
        id: fx.labels.foreign,
        organisationId: fx.otherOrg,
        name: "Foreign",
        color: "#2563eb",
        state: "active" as const,
      },
    ],
    issues: [
      issue("subject", fx.org, fx.projects.main, main.todo, fx.people.admin),
      issue("related", fx.org, fx.projects.main, main.todo, fx.people.admin),
      issue("retired", fx.org, fx.projects.main, main.todo, fx.people.admin, {
        archivedAt,
      }),
      issue("tracker", fx.org, fx.projects.main, main.todo, fx.people.admin, { type: "tracker" }),
      issue("mainChild", fx.org, fx.projects.main, main.todo, fx.people.admin, {
        parentId: fx.issues.tracker.id,
      }),
      issue("legacy", fx.org, fx.projects.main, main.todo, fx.people.admin, { type: "tracker" }),
      issue("archivedChild", fx.org, fx.projects.archived, archivedState.todo, fx.people.admin, {
        parentId: fx.issues.legacy.id,
      }),
      issue("alphaChild", fx.org, fx.projects.alpha, alpha.todo, fx.people.admin, {
        parentId: fx.issues.tracker.id,
      }),
      issue("betaChild", fx.org, fx.projects.beta, beta.todo, fx.people.admin, {
        parentId: fx.issues.tracker.id,
      }),
      issue("gated", fx.org, fx.projects.gated, gatedState.todo, fx.people.admin),
      issue(
        "frontendIssue",
        fx.org,
        fx.projects.frontend,
        fx.states.frontend.todo,
        fx.people.admin,
      ),
      issue("foreign", fx.otherOrg, fx.projects.foreign, fx.states.foreign.todo, fx.people.foreign),
    ],
    documents: [
      {
        id: fx.documents.gate,
        organisationId: fx.org,
        issueId: fx.issues.gated.id,
        originalProjectId: fx.projects.gated,
        reference: "GATE-DOC-1",
        type: "general" as const,
        documentTypeId: null,
        authorId: fx.people.admin,
        archivedAt: null,
      },
    ],
    issueLabels: [
      {
        organisationId: fx.org,
        issueId: fx.issues.frontendIssue.id,
        labelId: fx.labels.frontend,
      },
    ],
    documentRevisions: [
      {
        organisationId: fx.org,
        documentId: fx.documents.gate,
        number: 1,
        title: "Gate",
        content: "Gate body",
        authorId: fx.people.admin,
      },
    ],
  };
}

const eventOf = (payload: string) => {
  const change = JSON.parse(payload) as { identifier: string; action: string };
  return `${change.identifier} ${change.action}`;
};

const summarise = (d: Detail): Summary => ({
  id: d.id,
  identifier: d.identifier,
  title: d.title,
  summary: d.summary,
  description: d.description,
  state: d.state.type,
  stateId: d.state.id,
  readyForAgents: d.readyForAgents,
  version: d.version,
  assigneeId: d.assignee?.userId ?? null,
  parent: d.parent?.identifier ?? null,
  labelIds: d.labels.map(({ id }) => id),
  mentions: d.mentions.map(({ userId }) => userId),
  estimate: d.estimate,
  priority: d.priority,
});

const edit = (version: number, changes: Omit<Partial<Edit>, "version"> = {}): Edit => ({
  version,
  ...changes,
});

const sorted = (values: readonly string[]) => [...values].sort();

/** The audit trail of an issue: each action with its changed fields, sorted. */
function auditTrail(
  records: readonly { readonly action: string; readonly changes: Record<string, unknown> }[],
) {
  return sorted(
    records.map(({ action, changes }) => {
      const fields = Array.isArray(changes.fields) ? changes.fields.map(String) : [];
      return `${action}|${sorted(fields).join(",")}`;
    }),
  );
}

function sortRows(values: readonly Row[]) {
  return [...values].sort((a, b) => (a.identifier < b.identifier ? -1 : 1));
}

function seedSqlite(db: SqliteDatabase, fx: Fixture) {
  const data = rows(fx);
  return Effect.gen(function* () {
    yield* db.insert(sqlite.organisations).values(data.organisations);
    yield* db.insert(sqlite.fleets).values(data.fleets);
    yield* db.insert(sqlite.users).values(data.users);
    yield* db.insert(sqlite.initiatives).values(data.initiatives);
    yield* db.insert(sqlite.projects).values(data.projects);
    yield* db
      .insert(sqlite.states)
      .values(
        data.states.map((row) => ({ ...row, ...workflowStateNameValues({ name: row.name }) })),
      );
    yield* db.insert(sqlite.labels).values(data.labels);
    yield* db.insert(sqlite.issues).values(
      data.issues.map((row) => ({
        ...row,
        ...issueTextValues({ title: row.title, summary: row.summary }),
      })),
    );
    yield* db.insert(sqlite.issueLabels).values(data.issueLabels);
    yield* insertIssueDocumentsSqlite(db, data.documents);
    yield* db.insert(sqlite.documentRevisions).values(data.documentRevisions);
  });
}

function seedPostgres(fx: Fixture) {
  const data = rows(fx);
  return Effect.gen(function* () {
    const db = yield* Database;
    yield* db.insert(postgres.organisations).values(data.organisations);
    yield* db.insert(postgres.fleets).values(data.fleets);
    yield* db.insert(postgres.users).values(data.users);
    yield* db.insert(postgres.initiatives).values(data.initiatives);
    yield* db.insert(postgres.projects).values(data.projects);
    yield* db.insert(postgres.states).values(data.states);
    yield* db.insert(postgres.labels).values(data.labels);
    yield* db.insert(postgres.issues).values(data.issues);
    yield* db.insert(postgres.issueLabels).values(data.issueLabels);
    yield* insertIssueDocumentsPostgres(db, data.documents);
    yield* db.insert(postgres.documentRevisions).values(data.documentRevisions);
  });
}

const settle = (effect: Effect.Effect<Summary, unknown>): Effect.Effect<Outcome> =>
  effect.pipe(
    Effect.map((summary): Outcome => ({ kind: "saved", summary })),
    Effect.catch((error) => Effect.succeed<Outcome>({ kind: "refused", error })),
  );

function decisionFor(
  fx: Fixture,
  issue: string,
  documentId: string,
  revision: number,
  decisionId: string,
  design: boolean,
) {
  const approve = design ? approveDesign : approveDocument;
  const document = { issueId: issue, documentId, documentRevision: revision };
  return {
    id: decisionId,
    organisationId: fx.org,
    identifier: "D-00001-GATE",
    projectId: fx.projects.gated,
    status: "accepted" as const,
    choices: {
      recommendedOptionId: approve,
      options: [
        { id: approve, label: "Approve" },
        { id: requestDesignChanges, label: "Request changes" },
      ],
      ...(design ? { designApproval: document } : { documentApproval: document }),
    },
    selectedOptionId: approve,
    acceptedAt: new Date("2026-12-01T09:00:00.000Z"),
    acceptedByUserId: fx.people.admin,
    recordedById: fx.people.admin,
    title: "Approve the gate document",
    decidedOn: "2026-12-01",
    decision: "Approve the revision.",
    madeByType: "human" as const,
  };
}

function sqliteHarness(
  fx: Fixture,
  db: SqliteDatabase,
  other: SqliteDatabase,
  events: string[],
): Harness {
  const publish: IssueActivityPublisher = (payload) =>
    Effect.sync(() => {
      if (isIssueChange(payload)) events.push(eventOf(payload));
    });
  const memberOf = (who: Who) =>
    db
      .select()
      .from(sqlite.users)
      .where(eq(sqlite.users.id, fx.people[who]))
      .pipe(Effect.map(([row]) => row as Member));
  const editOn = (conn: SqliteDatabase, who: Who, name: Named, body: Edit) =>
    Effect.flatMap(memberOf(who), (member) =>
      editIssueSqlite(sqliteIssueActivity(conn, publish), member, fx.issues[name].identifier, body),
    ).pipe(Effect.map(summarise));
  const archiveOn = (
    conn: SqliteDatabase,
    who: Who,
    name: Named,
    archive: boolean,
    version?: number,
  ) =>
    Effect.flatMap(memberOf(who), (member) =>
      setIssueArchivedSqlite(
        sqliteIssueActivity(conn, publish),
        member,
        fx.issues[name].identifier,
        archive,
        version,
      ),
    ).pipe(Effect.map(summarise));
  const rowsNow = () =>
    db
      .select({
        identifier: sqlite.issues.identifier,
        version: sqlite.issues.version,
        title: sqlite.issues.title,
        stateId: sqlite.issues.stateId,
        assigneeId: sqlite.issues.assigneeId,
        readyForAgents: sqlite.issues.readyForAgents,
        archivedAt: sqlite.issues.archivedAt,
        parentId: sqlite.issues.parentId,
      })
      .from(sqlite.issues)
      .where(eq(sqlite.issues.organisationId, fx.org))
      .pipe(
        Effect.map((list) =>
          sortRows(
            list.map(({ archivedAt, ...row }) => ({ ...row, archived: archivedAt !== null })),
          ),
        ),
      );
  const rowOf = (name: Named) =>
    rowsNow().pipe(
      Effect.map((list) => {
        const found = list.find((row) => row.identifier === fx.issues[name].identifier);
        if (!found) throw new Error(`No issue ${name}`);
        return found;
      }),
    );
  const countRows = (
    table: "issues" | "activity" | "audits" | "notifications" | "labels" | "relations",
  ): Effect.Effect<number, unknown> => {
    const count = (list: readonly unknown[]) => list.length;
    switch (table) {
      case "issues":
        return db
          .select()
          .from(sqlite.issues)
          .where(eq(sqlite.issues.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "activity":
        return db
          .select()
          .from(sqlite.issueActivity)
          .where(eq(sqlite.issueActivity.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "audits":
        return db
          .select()
          .from(sqlite.auditLogs)
          .where(eq(sqlite.auditLogs.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "notifications":
        return db
          .select()
          .from(sqlite.issueNotifications)
          .where(eq(sqlite.issueNotifications.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "labels":
        return db
          .select()
          .from(sqlite.issueLabels)
          .where(eq(sqlite.issueLabels.organisationId, fx.org))
          .pipe(Effect.map(count));
      case "relations":
        return db
          .select()
          .from(sqlite.issueRelations)
          .where(eq(sqlite.issueRelations.organisationId, fx.org))
          .pipe(Effect.map(count));
    }
  };
  return {
    fx,
    edit: (who, name, body) => editOn(db, who, name, body),
    archive: (who, name, archive, version) => archiveOn(db, who, name, archive, version),
    race: (who, name, [first, second]) =>
      Effect.all([settle(editOn(db, who, name, first)), settle(editOn(other, who, name, second))], {
        concurrency: "unbounded",
      }),
    patch: (name, values) =>
      db
        .update(sqlite.issues)
        .set(values)
        .where(eq(sqlite.issues.id, fx.issues[name].id))
        .pipe(Effect.asVoid),
    decideGate: (design = false) =>
      Effect.gen(function* () {
        if (design) {
          yield* db
            .update(sqlite.projects)
            .set({ requiredHumanApprovalTypes: ["design"] })
            .where(eq(sqlite.projects.id, fx.projects.gated));
          yield* db
            .update(sqlite.issueDocuments)
            .set({ type: "design" })
            .where(eq(sqlite.issueDocuments.id, fx.documents.gate));
        }
        const decisionId = id();
        const values = decisionFor(
          fx,
          fx.issues.gated.id,
          fx.documents.gate,
          1,
          decisionId,
          design,
        );
        yield* db.insert(sqlite.decisions).values({ ...values, ...decisionTextValues(values) });
        yield* db.insert(sqlite.decisionIssues).values({
          organisationId: fx.org,
          decisionId,
          issueId: fx.issues.gated.id,
        });
      }),
    rows: rowsNow,
    row: rowOf,
    counts: () =>
      Effect.all({
        issues: countRows("issues"),
        activity: countRows("activity"),
        audits: countRows("audits"),
        notifications: countRows("notifications"),
        labels: countRows("labels"),
        relations: countRows("relations"),
      }),
    edges: () =>
      Effect.gen(function* () {
        const ids = new Map(
          (yield* db
            .select()
            .from(sqlite.issues)
            .where(eq(sqlite.issues.organisationId, fx.org))).map(
            (row) => [row.id, row.identifier] as const,
          ),
        );
        const edges = yield* db
          .select()
          .from(sqlite.issueRelations)
          .where(eq(sqlite.issueRelations.organisationId, fx.org));
        return edges
          .map(
            ({ kind, sourceId, targetId }) => `${kind} ${ids.get(sourceId)}>${ids.get(targetId)}`,
          )
          .sort();
      }),
    notices: () =>
      db
        .select()
        .from(sqlite.issueNotifications)
        .where(eq(sqlite.issueNotifications.organisationId, fx.org))
        .pipe(Effect.map((list) => list.map(({ userId, type }) => `${userId}:${type}`).sort())),
    audits: (name) =>
      db
        .select({ action: sqlite.auditLogs.action, changes: sqlite.auditLogs.changes })
        .from(sqlite.auditLogs)
        .where(
          and(
            eq(sqlite.auditLogs.organisationId, fx.org),
            eq(sqlite.auditLogs.entityId, fx.issues[name].id),
          ),
        )
        .pipe(Effect.map((list) => auditTrail(list))),
    events: () => Effect.sync(() => [...events]),
  };
}

function postgresHarness(fx: Fixture, url: string, readEvents: Harness["events"]): Harness {
  const provided = <A, E>(effect: Effect.Effect<A, E, Database | SelectedDatabase>) =>
    Effect.scoped(effect.pipe(Effect.provide(databaseLayer(url))));
  const onDb = <A, E>(read: (db: (typeof Database)["Service"]) => Effect.Effect<A, E>) =>
    provided(Effect.flatMap(Database, read));
  const memberOf = (db: (typeof Database)["Service"], who: Who) =>
    db
      .select()
      .from(postgres.users)
      .where(eq(postgres.users.id, fx.people[who]))
      .pipe(Effect.map(([row]) => row as Member));
  const editOn = (who: Who, name: Named, body: Edit) =>
    provided(
      Effect.flatMap(Database, (db) =>
        Effect.flatMap(memberOf(db, who), (member) =>
          editIssue(member, fx.issues[name].identifier, body),
        ),
      ),
    ).pipe(Effect.map(summarise));
  const archiveOn = (who: Who, name: Named, archive: boolean, version?: number) =>
    provided(
      Effect.flatMap(Database, (db) =>
        Effect.flatMap(memberOf(db, who), (member) =>
          setIssueArchived(member, fx.issues[name].identifier, archive, version),
        ),
      ),
    ).pipe(Effect.map(summarise));
  const rowsNow = () =>
    onDb((db) =>
      db
        .select({
          identifier: postgres.issues.identifier,
          version: postgres.issues.version,
          title: postgres.issues.title,
          stateId: postgres.issues.stateId,
          assigneeId: postgres.issues.assigneeId,
          readyForAgents: postgres.issues.readyForAgents,
          archivedAt: postgres.issues.archivedAt,
          parentId: postgres.issues.parentId,
        })
        .from(postgres.issues)
        .where(eq(postgres.issues.organisationId, fx.org))
        .pipe(
          Effect.map((list) =>
            sortRows(
              list.map(({ archivedAt, ...row }) => ({ ...row, archived: archivedAt !== null })),
            ),
          ),
        ),
    );
  const rowOf = (name: Named) =>
    rowsNow().pipe(
      Effect.map((list) => {
        const found = list.find((row) => row.identifier === fx.issues[name].identifier);
        if (!found) throw new Error(`No issue ${name}`);
        return found;
      }),
    );
  const count = (list: readonly unknown[]) => list.length;
  const countRows = (
    table: "issues" | "activity" | "audits" | "notifications" | "labels" | "relations",
  ): Effect.Effect<number, unknown> =>
    onDb((db) => {
      switch (table) {
        case "issues":
          return db
            .select()
            .from(postgres.issues)
            .where(eq(postgres.issues.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "activity":
          return db
            .select()
            .from(postgres.issueActivity)
            .where(eq(postgres.issueActivity.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "audits":
          return db
            .select()
            .from(postgres.auditLogs)
            .where(eq(postgres.auditLogs.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "notifications":
          return db
            .select()
            .from(postgres.issueNotifications)
            .where(eq(postgres.issueNotifications.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "labels":
          return db
            .select()
            .from(postgres.issueLabels)
            .where(eq(postgres.issueLabels.organisationId, fx.org))
            .pipe(Effect.map(count));
        case "relations":
          return db
            .select()
            .from(postgres.issueRelations)
            .where(eq(postgres.issueRelations.organisationId, fx.org))
            .pipe(Effect.map(count));
      }
    });
  return {
    fx,
    edit: (who, name, body) => editOn(who, name, body),
    archive: (who, name, archive, version) => archiveOn(who, name, archive, version),
    race: (who, name, [first, second]) =>
      Effect.all([settle(editOn(who, name, first)), settle(editOn(who, name, second))], {
        concurrency: "unbounded",
      }),
    patch: (name, values) =>
      onDb((db) =>
        db
          .update(postgres.issues)
          .set(values)
          .where(eq(postgres.issues.id, fx.issues[name].id))
          .pipe(Effect.asVoid),
      ),
    decideGate: (design = false) =>
      onDb((db) =>
        Effect.gen(function* () {
          if (design) {
            yield* db
              .update(postgres.projects)
              .set({ requiredHumanApprovalTypes: ["design"] })
              .where(eq(postgres.projects.id, fx.projects.gated));
            yield* db
              .update(postgres.issueDocuments)
              .set({ type: "design" })
              .where(eq(postgres.issueDocuments.id, fx.documents.gate));
          }
          const decisionId = id();
          yield* db
            .insert(postgres.decisions)
            .values(decisionFor(fx, fx.issues.gated.id, fx.documents.gate, 1, decisionId, design));
          yield* db.insert(postgres.decisionIssues).values({
            organisationId: fx.org,
            decisionId,
            issueId: fx.issues.gated.id,
          });
        }),
      ),
    rows: rowsNow,
    row: rowOf,
    counts: () =>
      Effect.all({
        issues: countRows("issues"),
        activity: countRows("activity"),
        audits: countRows("audits"),
        notifications: countRows("notifications"),
        labels: countRows("labels"),
        relations: countRows("relations"),
      }),
    edges: () =>
      onDb((db) =>
        Effect.gen(function* () {
          const ids = new Map(
            (yield* db
              .select()
              .from(postgres.issues)
              .where(eq(postgres.issues.organisationId, fx.org))).map(
              (row) => [row.id, row.identifier] as const,
            ),
          );
          const edges = yield* db
            .select()
            .from(postgres.issueRelations)
            .where(eq(postgres.issueRelations.organisationId, fx.org));
          return edges
            .map(
              ({ kind, sourceId, targetId }) => `${kind} ${ids.get(sourceId)}>${ids.get(targetId)}`,
            )
            .sort();
        }),
      ),
    notices: () =>
      onDb((db) =>
        db
          .select()
          .from(postgres.issueNotifications)
          .where(eq(postgres.issueNotifications.organisationId, fx.org))
          .pipe(Effect.map((list) => list.map(({ userId, type }) => `${userId}:${type}`).sort())),
      ),
    audits: (name) =>
      onDb((db) =>
        db
          .select({ action: postgres.auditLogs.action, changes: postgres.auditLogs.changes })
          .from(postgres.auditLogs)
          .where(
            and(
              eq(postgres.auditLogs.organisationId, fx.org),
              eq(postgres.auditLogs.entityId, fx.issues[name].id),
            ),
          )
          .pipe(Effect.map((list) => auditTrail(list))),
      ),
    events: readEvents,
  };
}

async function withSqlite(body: Body) {
  const file = await isolatedSqliteDatabase();
  const events: string[] = [];
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(file.path);
          const other = yield* openSqlite(file.path);
          const fx = plan();
          yield* seedSqlite(db, fx);
          return yield* body(sqliteHarness(fx, db, other, events));
        }),
      ),
    );
  } finally {
    await file.drop();
  }
}

async function withPostgres(body: Body) {
  const fixture = await isolatedDatabase("issue_edits");
  const events: string[] = [];
  const listener = new Client({ connectionString: fixture.url });
  await listener.connect();
  await listener.query("LISTEN subspace_issues; LISTEN subspace_issue_test_barrier");
  listener.on("notification", (message) => {
    if (message.channel === "subspace_issues" && message.payload && isIssueChange(message.payload))
      events.push(eventOf(message.payload));
  });
  const readEvents = () =>
    Effect.promise(async () => {
      const token = crypto.randomUUID();
      const delivered = Promise.withResolvers<void>();
      const onBarrier = (message: Notification) => {
        if (message.channel === "subspace_issue_test_barrier" && message.payload === token)
          delivered.resolve();
      };
      listener.on("notification", onBarrier);
      try {
        // PostgreSQL delivers notifications in commit order. The marker follows the writes.
        await listener.query("select pg_notify('subspace_issue_test_barrier', $1)", [token]);
        await delivered.promise;
        return [...events];
      } finally {
        listener.off("notification", onBarrier);
      }
    }).pipe(Effect.timeout("2 seconds"));
  try {
    const fx = plan();
    await Effect.runPromise(
      Effect.scoped(seedPostgres(fx).pipe(Effect.provide(databaseLayer(fixture.url)))),
    );
    await Effect.runPromise(body(postgresHarness(fx, fixture.url, readEvents)));
  } finally {
    await listener.end();
    await fixture.drop();
  }
}

const engines: readonly Engine[] = [
  { name: "SQLite", skip: false, run: withSqlite },
  { name: "PostgreSQL", skip: !testDatabase, run: withPostgres },
];

const refusal = (error: unknown, status: number, detail: string) =>
  expect(error).toMatchObject({ status, detail });

/** Every count and record a refused change must leave as it was. */
function untouched(h: Harness) {
  return Effect.gen(function* () {
    return {
      rows: yield* h.rows(),
      counts: yield* h.counts(),
      edges: yield* h.edges(),
      notices: yield* h.notices(),
      events: yield* h.events(),
    };
  });
}

for (const engine of engines)
  describe.skipIf(engine.skip)(`issue edits on ${engine.name}`, () => {
    const scenario = (title: string, body: Body) => test(title, () => engine.run(body), 60000);

    scenario("edits the issue, records one change and returns its detail", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* h.counts();
        const detail = yield* h.edit(
          "admin",
          "subject",
          edit(1, {
            title: "Renamed",
            priority: 2,
            description: `Review @[Cleo](member:${fx.people.mentioned})`,
            labelIds: [fx.labels.backend],
          }),
        );
        expect(detail).toMatchObject({
          identifier: "MAIN-1",
          title: "Renamed",
          version: 2,
          priority: 2,
          description: `Review @[Cleo](member:${fx.people.mentioned})`,
          mentions: [fx.people.mentioned],
          labelIds: [fx.labels.backend],
          readyForAgents: false,
        });
        const after = yield* h.counts();
        expect(after.issues).toBe(before.issues);
        expect(after.activity).toBe(before.activity + 1);
        expect(after.audits).toBe(before.audits + 1);
        expect(after.labels).toBe(before.labels + 1);
        expect(yield* h.audits("subject")).toEqual([
          "issueUpdated|description,labelIds,priority,title",
        ]);
        expect(yield* h.notices()).toEqual([`${fx.people.mentioned}:mentioned`]);
        expect(yield* h.events()).toEqual(["MAIN-1 issueUpdated"]);
      }),
    );

    scenario("keeps omitted labels, rejects an invalid replacement and clears an empty set", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const assigned = yield* h.edit(
          "admin",
          "subject",
          edit(1, { labelIds: [fx.labels.backend.toUpperCase(), fx.labels.frontend] }),
        );
        expect(sorted(assigned.labelIds)).toEqual(sorted([fx.labels.backend, fx.labels.frontend]));
        const omitted = yield* h.edit("admin", "subject", edit(2, { title: "Labels retained" }));
        expect(omitted.labelIds).toEqual(assigned.labelIds);
        const before = yield* untouched(h);
        for (const invalid of [fx.labels.foreign, fx.labels.retired, id()]) {
          refusal(
            yield* Effect.flip(
              h.edit("admin", "subject", edit(3, { labelIds: [fx.labels.backend, invalid] })),
            ),
            400,
            "Labels must be active and belong to the organisation.",
          );
          expect(yield* untouched(h)).toEqual(before);
        }
        const cleared = yield* h.edit("admin", "subject", edit(3, { labelIds: [] }));
        expect(cleared.labelIds).toEqual([]);
        // Replacing the subject's labels must not clear the frontend issue's assignment.
        expect((yield* h.counts()).labels).toBe(1);
        expect(yield* h.audits("subject")).toEqual([
          "issueUpdated|labelIds",
          "issueUpdated|labelIds",
          "issueUpdated|title",
        ]);
      }),
    );

    scenario("replaces the maximum 100 labels without accumulating assignments", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const ids = [fx.labels.backend, fx.labels.frontend, ...fx.labels.bulk];
        const assigned = yield* h.edit("admin", "subject", edit(1, { labelIds: ids }));
        expect(sorted(assigned.labelIds)).toEqual(sorted(ids));
        expect((yield* h.counts()).labels).toBe(101);
        const replaced = yield* h.edit(
          "admin",
          "subject",
          edit(2, { labelIds: [fx.labels.backend, fx.labels.backend] }),
        );
        expect(replaced.labelIds).toEqual([fx.labels.backend]);
        expect((yield* h.counts()).labels).toBe(2);
      }),
    );

    scenario("refuses a stale version and writes nothing", (h) =>
      Effect.gen(function* () {
        const before = yield* untouched(h);
        const refused = yield* Effect.flip(h.edit("admin", "subject", edit(7, { title: "Late" })));
        refusal(refused, 409, "The issue version is stale.");
        expect(refused).toMatchObject({ currentVersion: 1 });
        expect(yield* untouched(h)).toEqual(before);
      }),
    );

    scenario("lets one of two competing edits with the same version commit", (h) =>
      Effect.gen(function* () {
        const outcomes = yield* h.race("admin", "subject", [
          edit(1, { title: "First" }),
          edit(1, { title: "Second" }),
        ]);
        const winners = outcomes.flatMap((outcome) =>
          outcome.kind === "saved" ? [outcome.summary] : [],
        );
        const losers = outcomes.flatMap((outcome) =>
          outcome.kind === "refused" ? [outcome.error] : [],
        );
        expect(winners).toHaveLength(1);
        expect(losers).toHaveLength(1);
        expect(losers[0]).toMatchObject({
          status: 409,
          detail: "The issue version is stale.",
          currentVersion: 2,
        });
        expect(yield* h.row("subject")).toMatchObject({
          version: 2,
          title: winners[0]?.title,
        });
        expect(yield* h.events()).toEqual(["MAIN-1 issueUpdated"]);
      }),
    );

    scenario(
      "archives once, leaves a repeated archive unchanged and refuses a stale unarchive",
      (h) =>
        Effect.gen(function* () {
          const archived = yield* h.archive("admin", "subject", true, 1);
          expect(archived.version).toBe(2);
          expect(yield* h.row("subject")).toMatchObject({ archived: true, version: 2 });
          const before = yield* untouched(h);
          const again = yield* h.archive("admin", "subject", true);
          expect(again.version).toBe(2);
          expect(yield* untouched(h)).toEqual(before);
          const stale = yield* Effect.flip(h.archive("admin", "subject", false, 1));
          refusal(stale, 409, "The issue version is stale.");
          expect(stale).toMatchObject({ currentVersion: 2 });
          const restored = yield* h.archive("admin", "subject", false, 2);
          expect(restored.version).toBe(3);
          expect(yield* h.row("subject")).toMatchObject({ archived: false, version: 3 });
          expect(yield* h.events()).toEqual(["MAIN-1 issueArchived", "MAIN-1 issueUnarchived"]);
          expect(yield* h.audits("subject")).toEqual(["issueArchived|", "issueUnarchived|"]);
        }),
    );

    scenario("archiving clears readiness and records the cleared flag with the change", (h) =>
      Effect.gen(function* () {
        yield* h.patch("subject", { readyForAgents: true });
        const archived = yield* h.archive("admin", "subject", true, 1);
        expect(archived).toMatchObject({ readyForAgents: false, version: 2 });
        expect(yield* h.audits("subject")).toEqual(["issueArchived|readyForAgents"]);
        expect(yield* h.events()).toEqual(["MAIN-1 issueArchived"]);
      }),
    );

    scenario("clears readiness on assignment and refuses readiness that cannot hold", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        yield* h.patch("subject", { readyForAgents: true });
        const assigned = yield* h.edit(
          "admin",
          "subject",
          edit(1, { assigneeId: fx.people.assignee }),
        );
        expect(assigned).toMatchObject({
          readyForAgents: false,
          assigneeId: fx.people.assignee,
          version: 2,
        });
        expect(yield* h.audits("subject")).toEqual(["issueUpdated|assigneeId,readyForAgents"]);
        refusal(
          yield* Effect.flip(h.edit("admin", "subject", edit(2, { readyForAgents: true }))),
          400,
          "Remove the assignee before marking the issue ready for agents.",
        );
        refusal(
          yield* Effect.flip(h.edit("admin", "tracker", edit(1, { readyForAgents: true }))),
          400,
          "Trackers cannot be marked ready for agents.",
        );
        refusal(
          yield* Effect.flip(
            h.edit(
              "admin",
              "related",
              edit(1, { stateId: fx.states.main.done, readyForAgents: true }),
            ),
          ),
          400,
          "Reopen the issue before marking it ready for agents.",
        );
      }),
    );

    scenario("waits for a general human approval before readiness, then allows it", (h) =>
      Effect.gen(function* () {
        const before = yield* untouched(h);
        const blocked = yield* Effect.flip(
          h.edit("admin", "gated", edit(1, { readyForAgents: true })),
        );
        refusal(blocked, 409, "GATE-DOC-1 needs human approval of revision 1.");
        expect(yield* untouched(h)).toEqual(before);
        yield* h.decideGate();
        const ready = yield* h.edit("admin", "gated", edit(1, { readyForAgents: true }));
        expect(ready).toMatchObject({ readyForAgents: true, version: 2 });
        expect(yield* h.events()).toEqual(["GATE-1 issueUpdated"]);
      }),
    );

    scenario("assigns a tracker's unassigned children across projects", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const tracker = yield* h.edit(
          "admin",
          "tracker",
          edit(1, { assigneeId: fx.people.assignee, assignUnassignedChildren: true }),
        );
        expect(tracker).toMatchObject({ version: 2, assigneeId: fx.people.assignee });
        for (const name of ["mainChild", "alphaChild", "betaChild"] as const)
          expect(yield* h.row(name)).toMatchObject({
            assigneeId: fx.people.assignee,
            version: 2,
          });
        expect(yield* h.audits("alphaChild")).toEqual(["issueUpdated|assigneeId"]);
        expect(sorted(yield* h.events())).toEqual([
          "ALPHA-1 issueUpdated",
          "BETA-1 issueUpdated",
          "MAIN-4 issueUpdated",
          "MAIN-5 issueUpdated",
        ]);
      }),
    );

    scenario(
      "moves a tracker's open children to each project's Backlog and derives the tracker",
      (h) =>
        Effect.gen(function* () {
          const fx = h.fx;
          refusal(
            yield* Effect.flip(
              h.edit("admin", "tracker", edit(1, { stateId: fx.states.main.backlog })),
            ),
            400,
            "Tracker state is derived. Confirm moving its open children.",
          );
          refusal(
            yield* Effect.flip(
              h.edit(
                "admin",
                "tracker",
                edit(1, { stateId: fx.states.main.started, moveOpenChildren: true }),
              ),
            ),
            400,
            "Choose a Backlog or Todo state for the open children.",
          );
          const moved = yield* h.edit(
            "admin",
            "tracker",
            edit(1, { stateId: fx.states.main.backlog, moveOpenChildren: true }),
          );
          expect(moved).toMatchObject({ state: "backlog", version: 3 });
          expect(yield* h.row("tracker")).toMatchObject({
            stateId: fx.states.main.backlog,
            version: 3,
          });
          expect(yield* h.row("mainChild")).toMatchObject({
            stateId: fx.states.main.backlog,
            version: 2,
          });
          expect(yield* h.row("alphaChild")).toMatchObject({
            stateId: fx.states.alpha.backlog,
            version: 2,
          });
          expect(yield* h.row("betaChild")).toMatchObject({
            stateId: fx.states.beta.backlog,
            version: 2,
          });
          expect(sorted(yield* h.events())).toEqual([
            "ALPHA-1 issueUpdated",
            "BETA-1 issueUpdated",
            "MAIN-4 issueUpdated",
            "MAIN-4 issueUpdated",
            "MAIN-5 issueUpdated",
          ]);
        }),
    );

    scenario("refuses a captain's tracker assignment that reaches another fleet's child", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(
            h.edit(
              "captain",
              "tracker",
              edit(1, { assigneeId: fx.people.assignee, assignUnassignedChildren: true }),
            ),
          ),
          403,
          foreignFleetDetail,
        );
        expect(yield* untouched(h)).toEqual(before);
        const own = yield* h.edit(
          "captain",
          "alphaChild",
          edit(1, { assigneeId: fx.people.assignee }),
        );
        expect(own).toMatchObject({ assigneeId: fx.people.assignee, version: 2 });
        refusal(
          yield* Effect.flip(
            h.edit("captain", "betaChild", edit(1, { assigneeId: fx.people.assignee })),
          ),
          403,
          foreignFleetDetail,
        );
      }),
    );

    scenario("rolls a tracker edit back when a child belongs to an archived project", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        const refused = yield* Effect.flip(
          h.edit(
            "admin",
            "legacy",
            edit(1, { assigneeId: fx.people.assignee, assignUnassignedChildren: true }),
          ),
        );
        expect(refused).toMatchObject({
          status: 400,
          errors: { trackerChildren: ["A child belongs to an archived project."] },
        });
        expect(yield* untouched(h)).toEqual(before);
        expect(yield* h.audits("legacy")).toEqual([]);
      }),
    );

    scenario("refuses mentions, labels and parents that do not hold and writes nothing", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(
            h.edit(
              "admin",
              "subject",
              edit(1, { description: `@[Ian](member:${fx.people.inactive})` }),
            ),
          ),
          400,
          "Mention existing active members of this organisation.",
        );
        refusal(
          yield* Effect.flip(
            h.edit("admin", "subject", edit(1, { labelIds: [fx.labels.retired] })),
          ),
          400,
          "Labels must be active and belong to the organisation.",
        );
        const parent = yield* Effect.flip(
          h.edit("admin", "subject", edit(1, { parentId: fx.issues.retired.identifier })),
        );
        refusal(parent, 409, "The parent is archived or would create a cycle.");
        expect(parent).toMatchObject({
          errors: { parentId: ["The parent is archived or would create a cycle."] },
        });
        expect(yield* untouched(h)).toEqual(before);
      }),
    );

    scenario(
      "refuses an archived issue, an archived project and another organisation's member",
      (h) =>
        Effect.gen(function* () {
          const before = yield* untouched(h);
          refusal(
            yield* Effect.flip(h.edit("admin", "retired", edit(1, { title: "Late" }))),
            409,
            "Unarchive the issue and project before editing.",
          );
          refusal(
            yield* Effect.flip(h.edit("admin", "archivedChild", edit(1, { title: "Late" }))),
            409,
            "Unarchive the issue and project before editing.",
          );
          refusal(
            yield* Effect.flip(h.edit("foreign", "subject", edit(1, { title: "Late" }))),
            404,
            "Issue not found.",
          );
          refusal(
            yield* Effect.flip(h.archive("foreign", "subject", true, 1)),
            404,
            "Issue not found.",
          );
          expect(yield* untouched(h)).toEqual(before);
        }),
    );

    scenario("derives a started tracker from a started child and records both changes", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const child = yield* h.edit(
          "admin",
          "mainChild",
          edit(1, { stateId: fx.states.main.started }),
        );
        expect(child).toMatchObject({ state: "started", version: 2 });
        expect(yield* h.row("tracker")).toMatchObject({
          stateId: fx.states.main.started,
          version: 2,
        });
        expect(sorted(yield* h.events())).toEqual(["MAIN-4 issueUpdated", "MAIN-5 issueUpdated"]);
      }),
    );

    scenario("refuses estimates the project scale or a tracker cannot hold", (h) =>
      Effect.gen(function* () {
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(h.edit("admin", "subject", edit(1, { estimate: 4 }))),
          400,
          "Choose an estimate on the project scale.",
        );
        refusal(
          yield* Effect.flip(h.edit("admin", "tracker", edit(1, { estimate: 3 }))),
          400,
          "Trackers cannot have an estimate.",
        );
        expect(yield* untouched(h)).toEqual(before);
        const estimated = yield* h.edit("admin", "subject", edit(1, { estimate: 3 }));
        expect(estimated).toMatchObject({ estimate: 3, version: 2 });
      }),
    );

    scenario("stores upper-case identifiers and retains or clears sparse UUID fields", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const edited = yield* h.edit(
          "admin",
          "subject",
          edit(1, {
            stateId: fx.states.main.todo.toUpperCase(),
            assigneeId: fx.people.assignee.toUpperCase(),
            parentId: fx.issues.tracker.id.toUpperCase(),
          }),
        );
        expect(edited).toMatchObject({
          stateId: fx.states.main.todo,
          assigneeId: fx.people.assignee,
          parent: "MAIN-4",
          version: 2,
        });
        expect(yield* h.audits("subject")).toEqual(["issueUpdated|assigneeId,parentId,stateId"]);
        expect(yield* h.events()).toEqual(["MAIN-1 issueUpdated"]);
        const retained = yield* h.edit(
          "admin",
          "subject",
          edit(2, { title: "Sparse edit", assigneeId: undefined }),
        );
        expect(retained).toMatchObject({ assigneeId: fx.people.assignee, parent: "MAIN-4" });
        const cleared = yield* h.edit(
          "admin",
          "subject",
          edit(3, { assigneeId: null, parentId: null }),
        );
        expect(cleared).toMatchObject({ assigneeId: null, parent: null, version: 4 });
      }),
    );

    scenario("gates frontend work on design approval and keeps its label from agents", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const before = yield* untouched(h);
        refusal(
          yield* Effect.flip(
            h.edit("admin", "frontendIssue", edit(1, { stateId: fx.states.frontend.started })),
          ),
          409,
          frontendDesignApprovalRequired,
        );
        refusal(
          yield* Effect.flip(h.edit("captain", "frontendIssue", edit(1, { labelIds: [] }))),
          403,
          "Ask a person to remove the frontend label.",
        );
        expect(yield* untouched(h)).toEqual(before);
        const relabelled = yield* h.edit("admin", "frontendIssue", edit(1, { labelIds: [] }));
        expect(relabelled).toMatchObject({ labelIds: [], version: 2 });
        expect(yield* h.events()).toEqual(["FRONT-1 issueUpdated"]);
      }),
    );

    scenario("moves an issue under another tracker and refreshes that tracker's state", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const moved = yield* h.edit(
          "admin",
          "related",
          edit(1, {
            parentId: fx.issues.legacy.identifier,
            stateId: fx.states.main.started,
          }),
        );
        expect(moved).toMatchObject({ parent: "MAIN-6", state: "started", version: 2 });
        expect(yield* h.row("legacy")).toMatchObject({
          stateId: fx.states.main.started,
          version: 2,
        });
        expect(sorted(yield* h.events())).toEqual(["MAIN-2 issueUpdated", "MAIN-6 issueUpdated"]);
      }),
    );

    scenario("requires screenshots when an explicitly gated issue gains the Frontend label", (h) =>
      Effect.gen(function* () {
        yield* h.decideGate(true);
        const labelIds = [h.fx.labels.frontend];
        const stateId = h.fx.states.gated.started;
        const needsApproval =
          "GATE-DOC-1 needs human approval of revision 1. Open decision D-00001-GATE.";
        for (const change of [{ stateId }, { readyForAgents: true }]) {
          refusal(
            yield* Effect.flip(h.edit("admin", "gated", edit(1, { ...change, labelIds }))),
            409,
            needsApproval,
          );
        }
        const ready = yield* h.edit("admin", "gated", edit(1, { readyForAgents: true }));
        expect(ready.readyForAgents).toBe(true);
        refusal(
          yield* Effect.flip(h.edit("admin", "gated", edit(2, { labelIds }))),
          409,
          needsApproval,
        );
        const started = yield* h.edit(
          "admin",
          "gated",
          edit(2, { readyForAgents: false, stateId }),
        );
        expect(started.state).toBe("started");
        refusal(
          yield* Effect.flip(h.edit("admin", "gated", edit(3, { labelIds }))),
          409,
          needsApproval,
        );
        expect((yield* h.row("gated")).version).toBe(3);
      }),
    );

    scenario("marks an issue as a duplicate and reopens it in the project's default state", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const duplicated = yield* h.edit(
          "admin",
          "related",
          edit(1, { relations: { duplicateOf: fx.issues.subject.identifier } }),
        );
        expect(duplicated).toMatchObject({ state: "duplicate", version: 2 });
        expect(yield* h.edges()).toEqual(["duplicateOf MAIN-2>MAIN-1"]);
        const reopened = yield* h.edit(
          "admin",
          "related",
          edit(2, { relations: { duplicateOf: null } }),
        );
        expect(reopened).toMatchObject({
          state: "unstarted",
          stateId: fx.states.main.todo,
          version: 3,
        });
        expect(yield* h.edges()).toEqual([]);
        const both = ["MAIN-2 issueUpdated", "MAIN-1 issueUpdated"];
        expect(yield* h.events()).toEqual([...both, ...both]);
      }),
    );

    scenario("adds a relation with the edit and records it", (h) =>
      Effect.gen(function* () {
        const fx = h.fx;
        const edited = yield* h.edit(
          "admin",
          "subject",
          edit(1, { relations: { add: { blocks: [fx.issues.related.identifier] } } }),
        );
        expect(edited.version).toBe(2);
        expect(yield* h.edges()).toEqual(["blocks MAIN-1>MAIN-2"]);
        expect(yield* h.audits("subject")).toEqual(["issueUpdated|relations"]);
        // The issue at the other end hears of it and has no history of its own.
        expect(yield* h.audits("related")).toEqual([]);
        expect(yield* h.events()).toEqual(["MAIN-1 issueUpdated", "MAIN-2 issueUpdated"]);
      }),
    );
  });

test("keeps the comparison key with an edited title and the foreign keys intact in SQLite", async () => {
  const file = await isolatedSqliteDatabase();
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(file.path);
          const fx = plan();
          yield* seedSqlite(db, fx);
          const events: string[] = [];
          const publish: IssueActivityPublisher = (payload) =>
            Effect.sync(() => {
              if (isIssueChange(payload)) events.push(eventOf(payload));
            });
          const activity = sqliteIssueActivity(db, publish);
          const member = yield* db
            .select()
            .from(sqlite.users)
            .where(eq(sqlite.users.id, fx.people.admin))
            .pipe(Effect.map(([row]) => row as Member));
          yield* editIssueSqlite(
            activity,
            member,
            fx.issues.subject.identifier,
            edit(1, { title: "ÉCOLE" }),
          );
          const [row] = yield* db
            .select({ title: sqlite.issues.title, titleKey: sqlite.issues.titleKey })
            .from(sqlite.issues)
            .where(eq(sqlite.issues.id, fx.issues.subject.id));
          expect(row).toEqual({ title: "ÉCOLE", titleKey: sqliteComparisonKey("ÉCOLE") });
          expect(events).toEqual(["MAIN-1 issueUpdated"]);
          yield* editIssueSqlite(
            activity,
            member,
            fx.issues.tracker.identifier,
            edit(1, { assigneeId: fx.people.assignee, assignUnassignedChildren: true }),
          );
          expect(yield* db.$client<{ table: string }>`PRAGMA foreign_key_check`).toEqual([]);
          expect(sorted(events)).toEqual([
            "ALPHA-1 issueUpdated",
            "BETA-1 issueUpdated",
            "MAIN-1 issueUpdated",
            "MAIN-4 issueUpdated",
            "MAIN-5 issueUpdated",
          ]);
        }),
      ),
    );
  } finally {
    await file.drop();
  }
});
