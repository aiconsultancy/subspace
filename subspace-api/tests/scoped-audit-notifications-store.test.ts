import { insertIssueDocumentsPostgres, insertIssueDocumentsSqlite } from "./issue-document-fixture";
import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { Effect, Redacted } from "effect";
import { listAuditWith } from "../src/audit";
import { Database, databaseLayer } from "../src/db";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import * as sqlite from "../src/db/sqlite-schema";
import { githubStatusFor } from "../src/github-poll";
import {
  chooseSubscriptionWith,
  listNotificationsWith,
  listSubscribersWith,
  markAllNotificationsWith,
  markNotificationWith,
} from "../src/notifications";
import * as postgres from "../src/schema";
import type { AuditActor, AuditStore } from "../src/stores/audit/contract";
import { postgresAuditStore, recordAuditPostgres } from "../src/stores/audit/postgres";
import { recordAuditSqlite, sqliteAuditStore } from "../src/stores/audit/sqlite";
import type { NotificationStore } from "../src/stores/notifications/contract";
import { postgresNotificationStore } from "../src/stores/notifications/postgres";
import { sqliteNotificationStore } from "../src/stores/notifications/sqlite";
import type { GithubReadStore } from "../src/stores/github-read-settings/contract";
import {
  listPullRequestsWith,
  repoListWith,
  repositoryProjectsWith,
  setRepositoriesWith,
} from "../src/stores/github-read-settings/policy";
import { githubReadSettingsPostgres } from "../src/stores/github-read-settings/postgres";
import { githubReadSettingsSqlite } from "../src/stores/github-read-settings/sqlite";
import type { GithubPollStore } from "../src/stores/github-poll/contract";
import { postgresGithubPollStore } from "../src/stores/github-poll/postgres";
import { sqliteGithubPollStore } from "../src/stores/github-poll/sqlite";
import { postgresInitiativeAuthorisation } from "../src/stores/initiative-access/postgres";
import { sqliteInitiativeAuthorisation } from "../src/stores/initiative-access/sqlite";
import type { WorkReferenceStore } from "../src/stores/work-references/contract";
import { postgresWorkReferenceStore } from "../src/stores/work-references/postgres";
import { sqliteWorkReferenceStore } from "../src/stores/work-references/sqlite";
import { isolatedSqliteDatabase } from "./local-sqlite";

type Stores = {
  readonly audit: AuditStore;
  readonly notifications: NotificationStore;
  readonly reads: GithubReadStore;
  readonly poll: GithubPollStore;
  readonly references: WorkReferenceStore;
  readonly authorisation: ReturnType<typeof postgresInitiativeAuthorisation>;
};

type Scenario = {
  readonly org: string;
  readonly ada: AuditActor;
  readonly grace: AuditActor;
  readonly cara: AuditActor;
  readonly projectA: string;
  readonly projectB: string;
  readonly issueA: string;
  readonly issueB: string;
  readonly graceA: string;
  readonly adaB: string;
  readonly documents: readonly string[];
  readonly graceB: string;
};

type Backend = {
  readonly scenario: Scenario;
  readonly run: <A>(use: (stores: Stores) => Effect.Effect<A, unknown>) => Promise<A>;
  readonly setLead: (projectId: string, leadId: string) => Promise<void>;
  readonly drop: () => Promise<void>;
};

const id = () => crypto.randomUUID();
const at = (day: number) => new Date(Date.UTC(2026, 10, day, 9, 0, 0));

const actor = (
  organisationId: string,
  actorId: string,
  displayName: string,
  role: AuditActor["role"],
): AuditActor => ({
  id: actorId,
  organisationId,
  displayName,
  role,
  agentRank: null,
  agentFleetId: null,
  source: "rest",
});

/**
 * A scoped organisation with two initiatives. Grace is a viewer of the first only, and Cara has no
 * initiative at all. Each project, issue, pull request and notification sits under one initiative.
 * Ada is an administrator, and Ada leads both projects.
 */
function scenarioIds() {
  const org = id();
  const ada = id();
  const grace = id();
  const cara = id();
  const initiativeA = id();
  const initiativeB = id();
  const projectA = id();
  const projectB = id();
  const stateA = id();
  const stateB = id();
  const issueA = id();
  const issueB = id();
  const documents = [id(), id(), id(), id()];
  const pulls = { alpha: id(), beta: id(), gamma: id() };
  const notifications = { graceA: id(), graceB: id(), adaA: id(), adaB: id() };
  return {
    org,
    ada,
    grace,
    cara,
    initiativeA,
    initiativeB,
    projectA,
    projectB,
    stateA,
    stateB,
    issueA,
    issueB,
    documents,
    pulls,
    notifications,
  };
}

type Ids = ReturnType<typeof scenarioIds>;

const issueRow = (
  ids: Ids,
  issueId: string,
  projectId: string,
  stateId: string,
  identifier: string,
) => ({
  id: issueId,
  organisationId: ids.org,
  projectId,
  createdById: ids.ada,
  stateId,
  title: `Work ${identifier}`,
  summary: `Work on ${identifier}.`,
  identifier,
  number: 1,
  version: 1,
});

const noticeRow = (
  ids: Ids,
  notificationId: string,
  userId: string,
  issueId: string,
  projectId: string,
) => ({
  id: notificationId,
  organisationId: ids.org,
  userId,
  issueId,
  projectId,
  type: "issueCommentAdded" as const,
  createdAt: new Date(Date.UTC(2026, 11, 2, 9, 0, 0)),
  title: "Work",
  body: "Someone commented.",
  changeId: id(),
  actorUserId: ids.ada,
  commentId: null,
  readAt: null,
});

const pullRow = (ids: Ids, pullId: string, repository: string, number: number) => ({
  id: pullId,
  organisationId: ids.org,
  repository,
  number,
  title: `Change ${number}`,
  authorLogin: "ada",
  state: "open" as const,
  isDraft: false,
  headBranch: `feature/${number}`,
  baseBranch: "main",
  mergedAt: null,
  closedAt: null,
  githubUpdatedAt: at(number),
  lastObservedAt: at(number),
});

const linkRow = (ids: Ids, issueId: string, pullRequestId: string) => ({
  organisationId: ids.org,
  issueId,
  pullRequestId,
  kind: "mentions" as const,
  sources: ["title"],
  active: true,
  completion: "none" as const,
});

function seedRows(ids: Ids) {
  const project = (
    projectId: string,
    key: string,
    name: string,
    stateId: string,
    initiativeId: string,
  ) => ({
    id: projectId,
    organisationId: ids.org,
    key,
    name,
    leadId: ids.ada,
    createdByUserId: ids.ada,
    defaultStateId: stateId,
    initiativeId,
  });
  return {
    organisation: {
      id: ids.org,
      provider: "dev" as const,
      externalId: `scoped-${ids.org}`,
      initiativeAccessMode: "scoped" as const,
    },
    users: [
      {
        id: ids.ada,
        organisationId: ids.org,
        subject: `${ids.ada}@example.com`,
        displayName: "Ada Human",
        role: "admin" as const,
      },
      {
        id: ids.grace,
        organisationId: ids.org,
        subject: `${ids.grace}@example.com`,
        displayName: "Grace Member",
      },
      {
        id: ids.cara,
        organisationId: ids.org,
        subject: `${ids.cara}@example.com`,
        displayName: "Cara Quiet",
      },
    ],
    initiatives: [
      { id: ids.initiativeA, organisationId: ids.org, name: "Alpha", ownerId: ids.ada },
      { id: ids.initiativeB, organisationId: ids.org, name: "Beta", ownerId: ids.ada },
    ],
    memberships: [
      {
        organisationId: ids.org,
        initiativeId: ids.initiativeA,
        userId: ids.grace,
        role: "viewer" as const,
      },
    ],
    projects: [
      project(ids.projectA, "ALP", "Alpha project", ids.stateA, ids.initiativeA),
      project(ids.projectB, "BET", "Beta project", ids.stateB, ids.initiativeB),
    ],
    states: [
      {
        id: ids.stateA,
        organisationId: ids.org,
        projectId: ids.projectA,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: ids.stateB,
        organisationId: ids.org,
        projectId: ids.projectB,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
    ],
    issues: [
      issueRow(ids, ids.issueA, ids.projectA, ids.stateA, "ALP-1"),
      issueRow(ids, ids.issueB, ids.projectB, ids.stateB, "BET-1"),
    ],
    repositories: [
      { organisationId: ids.org, projectId: ids.projectA, repository: "example/alpha" },
      { organisationId: ids.org, projectId: ids.projectA, repository: "example/shared" },
      { organisationId: ids.org, projectId: ids.projectB, repository: "example/shared" },
      { organisationId: ids.org, projectId: ids.projectB, repository: "example/beta" },
    ],
    documents: ids.documents.map((documentId, index) => ({
      id: documentId,
      organisationId: ids.org,
      issueId: index % 2 === 0 ? ids.issueA : ids.issueB,
      originalProjectId: index < 2 ? ids.projectA : ids.projectB,
      reference: `DOC-${index + 1}`,
      type: "general" as const,
      authorId: ids.ada,
    })),
    pulls: [
      pullRow(ids, ids.pulls.alpha, "example/alpha", 1),
      pullRow(ids, ids.pulls.beta, "example/beta", 2),
      pullRow(ids, ids.pulls.gamma, "example/beta", 3),
    ],
    links: [
      linkRow(ids, ids.issueA, ids.pulls.alpha),
      linkRow(ids, ids.issueA, ids.pulls.beta),
      linkRow(ids, ids.issueB, ids.pulls.gamma),
      { ...linkRow(ids, ids.issueA, ids.pulls.gamma), active: false },
    ],
    notifications: [
      noticeRow(ids, ids.notifications.graceA, ids.grace, ids.issueA, ids.projectA),
      noticeRow(ids, ids.notifications.graceB, ids.grace, ids.issueB, ids.projectB),
      noticeRow(ids, ids.notifications.adaA, ids.ada, ids.issueA, ids.projectA),
      noticeRow(ids, ids.notifications.adaB, ids.ada, ids.issueB, ids.projectB),
    ],
  };
}

const auditFields = (
  projectId: string | null,
  entityId: string,
  action: string,
  summary: string,
) => ({
  action,
  entityType: action.startsWith("initiative") ? "Initiative" : "Project",
  entityId,
  projectId,
  summary,
  changes: {},
});

function scenarioFrom(ids: Ids): Scenario {
  return {
    org: ids.org,
    ada: actor(ids.org, ids.ada, "Ada Human", "admin"),
    grace: actor(ids.org, ids.grace, "Grace Member", "member"),
    cara: actor(ids.org, ids.cara, "Cara Quiet", "member"),
    projectA: ids.projectA,
    projectB: ids.projectB,
    issueA: ids.issueA,
    issueB: ids.issueB,
    graceA: ids.notifications.graceA,
    graceB: ids.notifications.graceB,
    adaB: ids.notifications.adaB,
    documents: ids.documents,
  };
}

const auditRows = (ids: Ids) => [
  auditFields(ids.projectA, ids.projectA, "project.updated", "Updated Alpha."),
  auditFields(ids.projectB, ids.projectB, "project.updated", "Updated Beta."),
  auditFields(null, ids.initiativeA, "initiative.memberAdded", "Added a member."),
];

async function sqliteBackend(): Promise<Backend> {
  const fixture = await isolatedSqliteDatabase();
  const withDb = <A>(use: (db: SqliteDatabase) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(fixture.path), use)));
  const ids = scenarioIds();
  const actors = { ada: actor(ids.org, ids.ada, "Ada Human", "admin") };
  const rows = seedRows(ids);
  await withDb((db) =>
    Effect.gen(function* () {
      yield* db.insert(sqlite.organisations).values(rows.organisation);
      yield* db.insert(sqlite.users).values(rows.users);
      yield* db.insert(sqlite.initiatives).values(rows.initiatives);
      yield* db.insert(sqlite.initiativeMemberships).values(rows.memberships);
      yield* db.insert(sqlite.projects).values(rows.projects);
      yield* db
        .insert(sqlite.states)
        .values(rows.states.map((state) => ({ ...state, ...workflowStateNameValues(state) })));
      yield* db
        .insert(sqlite.issues)
        .values(rows.issues.map((issue) => ({ ...issue, ...issueTextValues(issue) })));
      yield* db.insert(sqlite.projectRepositories).values(rows.repositories);
      yield* insertIssueDocumentsSqlite(db, rows.documents);
      yield* db.insert(sqlite.pullRequests).values(rows.pulls);
      yield* db.insert(sqlite.pullRequestLinks).values(rows.links);
      yield* db.insert(sqlite.issueNotifications).values(rows.notifications);
      yield* db.transaction((tx) =>
        Effect.gen(function* () {
          for (const fields of auditRows(ids)) yield* recordAuditSqlite(tx, actors.ada, fields);
        }),
      );
    }),
  );
  return {
    scenario: scenarioFrom(ids),
    run: (use) =>
      withDb((db) =>
        use({
          audit: sqliteAuditStore(db),
          notifications: sqliteNotificationStore(db),
          reads: githubReadSettingsSqlite(db),
          poll: sqliteGithubPollStore(db),
          references: sqliteWorkReferenceStore(db),
          authorisation: sqliteInitiativeAuthorisation(db),
        }),
      ),
    setLead: (projectId, leadId) =>
      withDb((db) =>
        db
          .update(sqlite.projects)
          .set({ leadId })
          .where(eq(sqlite.projects.id, projectId))
          .pipe(Effect.asVoid),
      ),
    drop: async () => fixture.drop(),
  };
}

async function postgresBackend(): Promise<Backend> {
  const { isolatedDatabase } = await import("./entra-stack");
  const database = await isolatedDatabase("scoped_audit_notifications");
  const layer = databaseLayer(database.url, 4);
  const run = <A>(use: (stores: Stores) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(
      Effect.flatMap(Database, (db) =>
        use({
          audit: postgresAuditStore(db),
          notifications: postgresNotificationStore(db),
          reads: githubReadSettingsPostgres(db),
          poll: postgresGithubPollStore(db),
          references: postgresWorkReferenceStore(db),
          authorisation: postgresInitiativeAuthorisation(db),
        }),
      ).pipe(Effect.provide(layer)),
    );
  const ids = scenarioIds();
  const actors = { ada: actor(ids.org, ids.ada, "Ada Human", "admin") };
  const rows = seedRows(ids);
  await Effect.runPromise(
    Effect.flatMap(Database, (db) =>
      Effect.gen(function* () {
        yield* db.insert(postgres.organisations).values(rows.organisation);
        yield* db.insert(postgres.users).values(rows.users);
        yield* db.insert(postgres.initiatives).values(rows.initiatives);
        yield* db.insert(postgres.initiativeMemberships).values(rows.memberships);
        yield* db.insert(postgres.projects).values(rows.projects);
        yield* db.insert(postgres.states).values(rows.states);
        yield* db.insert(postgres.issues).values(rows.issues);
        yield* db.insert(postgres.projectRepositories).values(rows.repositories);
        yield* insertIssueDocumentsPostgres(db, rows.documents);
        yield* db.insert(postgres.pullRequests).values(rows.pulls);
        yield* db.insert(postgres.pullRequestLinks).values(rows.links);
        yield* db.insert(postgres.issueNotifications).values(rows.notifications);
        yield* db.transaction((tx) =>
          Effect.gen(function* () {
            for (const fields of auditRows(ids)) yield* recordAuditPostgres(tx, actors.ada, fields);
          }),
        );
      }),
    ).pipe(Effect.provide(layer)),
  );
  return {
    scenario: scenarioFrom(ids),
    run,
    setLead: (projectId, leadId) =>
      Effect.runPromise(
        Effect.flatMap(Database, (db) =>
          db
            .update(postgres.projects)
            .set({ leadId })
            .where(eq(postgres.projects.id, projectId))
            .pipe(Effect.asVoid),
        ).pipe(Effect.provide(layer)),
      ),
    drop: () => database.drop(),
  };
}

function scopedTests(open: () => Promise<Backend>) {
  const withScenario = async (use: (backend: Backend) => Promise<void>) => {
    const backend = await open();
    try {
      await use(backend);
    } finally {
      await backend.drop();
    }
  };
  const integration = {
    secret: Redacted.make(""),
    client: null,
    organisationId: undefined,
    installationId: undefined,
  };

  test("work references require both original document project and current issue scope, and retain exact repository pairs", () =>
    withScenario(async ({ run, scenario }) => {
      const visible = (who: AuditActor) =>
        run(({ references, authorisation }) =>
          Effect.gen(function* () {
            const policy = yield* authorisation.load(who);
            return yield* references.visible(who, policy, {
              projects: [scenario.projectA, scenario.projectB],
              issues: [scenario.issueA, scenario.issueB],
              documents: scenario.documents,
              decisions: [],
              states: [],
              cycles: [],
              milestones: [],
              repositories: ["example/alpha", "example/beta"],
              eventProjects: [scenario.projectA, scenario.projectB],
            });
          }),
        );
      const grace = await visible(scenario.grace);
      expect(grace.projects).toEqual([scenario.projectA]);
      expect(grace.issues).toEqual([scenario.issueA]);
      expect(grace.documents).toEqual([scenario.documents[0]!]);
      expect(grace.repositories).toHaveLength(2);
      expect(grace.repositories).toEqual(
        expect.arrayContaining([
          { name: "example/alpha", projectId: scenario.projectA },
          { name: "example/beta", projectId: scenario.projectB },
        ]),
      );
      expect((await visible(scenario.ada)).documents.toSorted()).toEqual(
        scenario.documents.toSorted(),
      );
    }));

  test("audit shows a viewer only the projects their initiative reaches, and hides membership changes", () =>
    withScenario(async ({ run, scenario }) => {
      const list = (who: AuditActor, input: Parameters<typeof listAuditWith>[2]) =>
        run(({ audit }) => listAuditWith(audit, who, input));
      const grace = await list(scenario.grace, {});
      expect(grace.items.map(({ projectId }) => projectId)).toEqual([scenario.projectA]);
      const ada = await list(scenario.ada, {});
      expect(ada.items).toHaveLength(3);
      expect(ada.items.map(({ action }) => action)).toContain("initiative.memberAdded");
      expect(await list(scenario.grace, { project: "ALP" })).toMatchObject({
        items: [expect.objectContaining({ projectId: scenario.projectA })],
      });
      await expect(list(scenario.grace, { project: "BET" })).rejects.toMatchObject({
        status: 404,
        detail: "Project not found.",
      });
    }));

  test("audit refuses a caller who waits for initiative access, but not a visible project", () =>
    withScenario(async ({ run, scenario }) => {
      const list = (who: AuditActor, input: Parameters<typeof listAuditWith>[2]) =>
        run(({ audit }) => listAuditWith(audit, who, input));
      await expect(list(scenario.cara, {})).rejects.toMatchObject({ status: 403 });
      await expect(list(scenario.cara, { project: "ALP" })).rejects.toMatchObject({
        status: 404,
        detail: "Project not found.",
      });
    }));

  test("the inbox lists only notifications the scope shows, and waiting callers are refused", () =>
    withScenario(async ({ run, scenario }) => {
      const inbox = (who: AuditActor) =>
        run(({ notifications }) => listNotificationsWith(notifications, who, {}));
      expect((await inbox(scenario.grace)).items.map(({ id }) => id)).toEqual([scenario.graceA]);
      expect((await inbox(scenario.ada)).items.map(({ id }) => id)).toHaveLength(2);
      await expect(inbox(scenario.cara)).rejects.toMatchObject({ status: 403 });
    }));

  test("a hidden notification is not found and a visible one changes", () =>
    withScenario(async ({ run, scenario }) => {
      await expect(
        run(({ notifications }) =>
          markNotificationWith(notifications, scenario.grace, scenario.adaB, true),
        ),
      ).rejects.toMatchObject({ status: 404, detail: "Notification not found." });
      expect(
        await run(({ notifications }) =>
          markNotificationWith(notifications, scenario.grace, scenario.graceA, true),
        ),
      ).toMatchObject({ id: scenario.graceA, isRead: true });
      expect(
        await run(({ notifications }) => markAllNotificationsWith(notifications, scenario.grace)),
      ).toEqual({ count: 0 });
    }));

  test("subscriptions and subscriber lists refuse issues in initiatives the caller cannot reach", () =>
    withScenario(async ({ run, scenario }) => {
      await expect(
        run(({ notifications }) =>
          chooseSubscriptionWith(notifications, scenario.grace, scenario.issueB, true),
        ),
      ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
      await expect(
        run(({ notifications }) =>
          listSubscribersWith(notifications, scenario.grace, scenario.issueB, {}),
        ),
      ).rejects.toMatchObject({ status: 404, detail: "Issue not found." });
      expect(
        await run(({ notifications }) =>
          listSubscribersWith(notifications, scenario.grace, scenario.issueA, {}),
        ),
      ).toMatchObject({ items: expect.any(Array) });
    }));

  test("an issue's pull requests stay within the repositories its project maps, for a scoped caller", () =>
    withScenario(async ({ run, scenario }) => {
      const pulls = (who: AuditActor, reference: string) =>
        run(({ reads }) => listPullRequestsWith(reads, who, reference, {}));
      const numbers = (page: { items: readonly { number: number }[] }) =>
        page.items.map(({ number }) => number).sort();
      expect(numbers(await pulls(scenario.grace, scenario.issueA))).toEqual([1]);
      expect(numbers(await pulls(scenario.ada, scenario.issueA))).toEqual([1, 2]);
      await expect(pulls(scenario.grace, scenario.issueB)).rejects.toMatchObject({
        status: 404,
        detail: "Issue not found.",
      });
    }));

  test("repository project lists and a project's repositories stop at the caller's scope", () =>
    withScenario(async ({ run, scenario }) => {
      const projectsFor = (who: AuditActor, repository: string) =>
        run(({ reads }) => repositoryProjectsWith(reads, who, { repository })).then(({ items }) =>
          items.map(({ key }) => key),
        );
      expect(await projectsFor(scenario.grace, "example/shared")).toEqual(["ALP"]);
      expect(await projectsFor(scenario.ada, "example/shared")).toEqual(["ALP", "BET"]);
      await expect(projectsFor(scenario.cara, "example/shared")).rejects.toMatchObject({
        status: 403,
      });
      await expect(
        run(({ reads }) => repoListWith(reads, scenario.grace, "BET")),
      ).rejects.toMatchObject({ status: 404, detail: "Project not found." });
      const alpha = await run(({ reads }) => repoListWith(reads, scenario.grace, "ALP"));
      expect(alpha.items.map(({ repository }) => repository)).toEqual([
        "example/alpha",
        "example/shared",
      ]);
    }));

  test("the status counts distinct scoped repositories and actively linked readable pulls, and hides poll errors", () =>
    withScenario(async ({ run, scenario }) => {
      const state = {
        configured: false,
        organisationId: scenario.org,
        started: null,
        finished: null,
        errors: new Map([[scenario.org, 2]]),
        lastErrors: new Map<string, number>(),
      };
      const status = (who: AuditActor) => run(({ poll }) => githubStatusFor(poll, state, who));
      expect(await status(scenario.ada)).toMatchObject({
        repositoryCount: 3,
        pullRequestCount: 3,
        totalErrorCount: 2,
      });
      expect(await status(scenario.grace)).toMatchObject({
        repositoryCount: 2,
        pullRequestCount: 2,
        totalErrorCount: 0,
        lastPollErrorCount: 0,
      });
      await expect(status(scenario.cara)).rejects.toMatchObject({ status: 403 });
    }));

  test("a viewer who leads a project in their scope cannot change its repositories", () =>
    withScenario(async ({ run, setLead, scenario }) => {
      await setLead(scenario.projectA, scenario.grace.id);
      await expect(
        run(({ reads }) =>
          setRepositoriesWith(reads, integration, scenario.grace, "ALP", {
            version: 1,
            repositories: ["example/alpha"],
          }),
        ),
      ).rejects.toMatchObject({
        status: 403,
        detail: "Contributing to this project requires Contributor access.",
      });
    }));

  test("an administrator changes the repositories of a project in their scope", () =>
    withScenario(async ({ run, scenario }) => {
      const changed = await run(({ reads }) =>
        setRepositoriesWith(reads, integration, scenario.ada, "ALP", {
          version: 1,
          repositories: ["example/alpha", "example/new"],
        }),
      );
      expect(changed.items.map(({ repository }) => repository)).toEqual([
        "example/alpha",
        "example/new",
      ]);
    }));
}

describe("scoped audit, notification and GitHub reads on a migrated SQLite file", () => {
  scopedTests(sqliteBackend);
});

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "scoped audit, notification and GitHub reads on a fresh PostgreSQL database",
  () => {
    scopedTests(postgresBackend);
  },
);
