import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Option } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { issueTextValues, workflowStateNameValues } from "../src/db/sqlite-issue-text";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import * as postgres from "../src/schema";
import {
  decodeDeployment,
  decodePull,
  recordDeploymentEvent,
  recordPullRequestEvent,
} from "../src/github";
import type { GithubPull } from "../src/stores/github-poll/contract";
import { isolatedDatabase, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type PostgresDatabase = Awaited<ReturnType<typeof isolatedDatabase>>;

const id = () => crypto.randomUUID();
const hour = 3600_000;
const minute = 60_000;

/** Observations run an hour ahead so merged pulls land after the mappings were created. */
const base = () => Date.now() + hour;

type RawPull = {
  number: number;
  repository: string;
  title: string;
  body?: string | null;
  head?: string;
  state?: "open" | "closed";
  merged?: number;
  updated: number;
};

function rawPull(pull: RawPull) {
  const merged = pull.merged === undefined ? null : new Date(pull.merged).toISOString();
  return {
    number: pull.number,
    title: pull.title,
    body: pull.body ?? null,
    user: { login: "ada" },
    head: { ref: pull.head ?? `feature-${pull.number}` },
    base: { ref: "main" },
    state: pull.state ?? (merged ? "closed" : "open"),
    draft: false,
    merged_at: merged,
    closed_at: merged ? merged : null,
    updated_at: new Date(pull.updated).toISOString(),
  };
}

function observed(pull: RawPull): GithubPull {
  return {
    repository: pull.repository,
    pull: Option.getOrThrow(decodePull(rawPull(pull))),
  };
}

function webhookOf({ repository, pull }: GithubPull) {
  return { repository: { full_name: repository }, pull_request: pull };
}

function rawDeployment(
  repository: string,
  deploymentId: number,
  statusId: number,
  state: "success" | "failure",
) {
  return {
    repository: { full_name: repository },
    deployment: {
      id: deploymentId,
      sha: "a".repeat(40),
      environment: "production",
    },
    deployment_status: {
      id: statusId,
      state,
      created_at: "2026-12-01T10:00:00.000Z",
    },
  };
}

type DeploymentStatus = { environment?: string; created_at?: string };

function deploymentOf(
  repository: string,
  deploymentId: number,
  statusId: number,
  status: DeploymentStatus = {},
) {
  const event = rawDeployment(repository, deploymentId, statusId, "success");
  return Option.getOrThrow(
    decodeDeployment({
      ...event,
      deployment_status: { ...event.deployment_status, ...status },
    }),
  );
}

/** One organisation with a mapped web project, a mapped API project with an alias, and an archived project. */
function fixture() {
  const org = id();
  const foreignOrg = id();
  const user = id();
  const foreignUser = id();
  const projects = { web: id(), api: id(), old: id(), foreign: id() };
  const states = {
    webTodo: id(),
    webDone: id(),
    webCanceled: id(),
    apiTodo: id(),
    apiDone: id(),
    oldTodo: id(),
    oldDone: id(),
    foreignTodo: id(),
    foreignDone: id(),
  };
  const issues = {
    tracker: id(),
    child: id(),
    two: id(),
    canceled: id(),
    archived: id(),
    aliased: id(),
    foreign: id(),
  };
  const issue = (
    issueId: string,
    organisationId: string,
    projectId: string,
    stateId: string,
    identifier: string,
    fields: { type?: "issue" | "tracker"; parentId?: string; readyForAgents?: boolean } = {},
  ) => ({
    id: issueId,
    organisationId,
    projectId,
    createdById: organisationId === org ? user : foreignUser,
    stateId,
    title: `Work ${identifier}`,
    summary: `Summary ${identifier}.`,
    identifier,
    number: Number(identifier.split("-")[1]),
    type: fields.type ?? ("issue" as const),
    parentId: fields.parentId ?? null,
    readyForAgents: fields.readyForAgents ?? false,
    version: 1,
  });
  return {
    org,
    foreignOrg,
    user,
    foreignUser,
    projects,
    states,
    issues,
    organisations: [org, foreignOrg].map((organisation) => ({
      id: organisation,
      provider: "dev" as const,
      externalId: organisation,
    })),
    users: [
      { id: user, organisationId: org, subject: `${user}@example.com`, displayName: "Ada Lead" },
      {
        id: foreignUser,
        organisationId: foreignOrg,
        subject: `${foreignUser}@example.com`,
        displayName: "Fay Foreign",
      },
    ],
    projectRows: [
      {
        id: projects.web,
        organisationId: org,
        key: "WEB",
        name: "Web",
        leadId: user,
        createdByUserId: user,
        defaultStateId: states.webTodo,
      },
      {
        id: projects.api,
        organisationId: org,
        key: "API",
        name: "API",
        leadId: user,
        createdByUserId: user,
        defaultStateId: states.apiTodo,
      },
      {
        id: projects.old,
        organisationId: org,
        key: "OLD",
        name: "Old",
        leadId: user,
        createdByUserId: user,
        defaultStateId: states.oldTodo,
        archivedAt: new Date(base() - 2 * hour),
      },
      {
        id: projects.foreign,
        organisationId: foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: foreignUser,
        createdByUserId: foreignUser,
        defaultStateId: states.foreignTodo,
      },
    ],
    stateRows: [
      {
        id: states.webTodo,
        organisationId: org,
        projectId: projects.web,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: states.webDone,
        organisationId: org,
        projectId: projects.web,
        name: "Done",
        type: "completed" as const,
        position: 1,
      },
      {
        id: states.webCanceled,
        organisationId: org,
        projectId: projects.web,
        name: "Cancelled",
        type: "canceled" as const,
        position: 2,
      },
      {
        id: states.apiTodo,
        organisationId: org,
        projectId: projects.api,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: states.apiDone,
        organisationId: org,
        projectId: projects.api,
        name: "Done",
        type: "completed" as const,
        position: 1,
      },
      {
        id: states.oldTodo,
        organisationId: org,
        projectId: projects.old,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: states.oldDone,
        organisationId: org,
        projectId: projects.old,
        name: "Done",
        type: "completed" as const,
        position: 1,
      },
      {
        id: states.foreignTodo,
        organisationId: foreignOrg,
        projectId: projects.foreign,
        name: "Todo",
        type: "unstarted" as const,
        position: 0,
      },
      {
        id: states.foreignDone,
        organisationId: foreignOrg,
        projectId: projects.foreign,
        name: "Done",
        type: "completed" as const,
        position: 1,
      },
    ],
    issueRows: [
      issue(issues.tracker, org, projects.web, states.webTodo, "WEB-3", { type: "tracker" }),
      issue(issues.child, org, projects.web, states.webTodo, "WEB-1", {
        parentId: issues.tracker,
        readyForAgents: true,
      }),
      issue(issues.two, org, projects.web, states.webTodo, "WEB-2"),
      issue(issues.canceled, org, projects.web, states.webCanceled, "WEB-4"),
      issue(issues.archived, org, projects.old, states.oldTodo, "OLD-1"),
      issue(issues.aliased, org, projects.api, states.apiTodo, "API-7"),
      issue(issues.foreign, foreignOrg, projects.foreign, states.foreignTodo, "FOR-1"),
    ],
    aliases: [{ organisationId: org, identifier: "LEGACY-7", issueId: issues.aliased }],
    repositories: [
      { organisationId: org, projectId: projects.web, repository: "example/app" },
      { organisationId: org, projectId: projects.api, repository: "example/api" },
      { organisationId: org, projectId: projects.old, repository: "example/old" },
      { organisationId: foreignOrg, projectId: projects.foreign, repository: "example/app" },
    ],
  };
}

type Fixture = ReturnType<typeof fixture>;

type Harness = {
  readonly moveToUnmappedProject: (data: Fixture, scoped: boolean) => Promise<void>;
  readonly seed: () => Promise<Fixture>;
  readonly observe: (organisationId: string, pull: GithubPull) => Promise<void>;
  readonly deploy: (
    organisationId: string,
    repository: string,
    deploymentId: number,
    statusId: number,
    status?: DeploymentStatus,
  ) => Promise<void>;
  readonly issue: (
    issueId: string,
  ) => Promise<{ stateId: string; readyForAgents: boolean; version: number }>;
  readonly pulls: (organisationId: string) => Promise<string[]>;
  readonly link: (
    organisationId: string,
    repository: string,
    number: number,
    issueId: string,
  ) => Promise<{ kind: string; active: boolean; completion: string } | undefined>;
  readonly activity: (organisationId: string, issueId: string) => Promise<string[]>;
  readonly deployments: (organisationId: string) => Promise<string[]>;
  readonly published?: () => string[];
  readonly failPullLinkActivity: () => Promise<() => Promise<void>>;
};

function postgresHarness(database: PostgresDatabase): Harness {
  const layer = databaseLayer(database.url, 4);
  const run = <A>(effect: Effect.Effect<A, unknown, Database | SelectedDatabase>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));
  const withDb = <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) =>
    run(Effect.flatMap(Database, use));
  const seed = (db: PgDb) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* db.insert(postgres.organisations).values(data.organisations);
      yield* db.insert(postgres.users).values(data.users);
      yield* db.insert(postgres.projects).values(data.projectRows);
      yield* db.insert(postgres.states).values(data.stateRows);
      yield* db.insert(postgres.issues).values([data.issueRows[0]!]);
      yield* db.insert(postgres.issues).values(data.issueRows.slice(1));
      yield* db.insert(postgres.issueAliases).values(data.aliases);
      yield* db.insert(postgres.projectRepositories).values(data.repositories);
      return data;
    });
  return {
    moveToUnmappedProject: (data, scoped) =>
      withDb((db) =>
        Effect.gen(function* () {
          yield* db
            .update(postgres.organisations)
            .set({ initiativeAccessMode: scoped ? "scoped" : "organisation" })
            .where(eq(postgres.organisations.id, data.org));
          yield* db
            .update(postgres.issues)
            .set({ projectId: data.projects.api, stateId: data.states.apiTodo })
            .where(eq(postgres.issues.id, data.issues.child));
        }),
      ),
    seed: () => withDb(seed),
    observe: (organisationId, pull) => run(recordPullRequestEvent(webhookOf(pull), organisationId)),
    deploy: (organisationId, repository, deploymentId, statusId, status) =>
      run(
        recordDeploymentEvent(
          deploymentOf(repository, deploymentId, statusId, status),
          organisationId,
        ),
      ),
    issue: (issueId) =>
      withDb((db) =>
        db
          .select({
            stateId: postgres.issues.stateId,
            readyForAgents: postgres.issues.readyForAgents,
            version: postgres.issues.version,
          })
          .from(postgres.issues)
          .where(eq(postgres.issues.id, issueId))
          .pipe(Effect.map(([row]) => row!)),
      ),
    pulls: (organisationId) =>
      withDb((db) =>
        db
          .select({
            repository: postgres.pullRequests.repository,
            number: postgres.pullRequests.number,
            state: postgres.pullRequests.state,
          })
          .from(postgres.pullRequests)
          .where(eq(postgres.pullRequests.organisationId, organisationId))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => `${row.repository}#${row.number}:${row.state}`).sort(),
            ),
          ),
      ),
    link: (organisationId, repository, number, issueId) =>
      withDb((db) =>
        db
          .select({
            kind: postgres.pullRequestLinks.kind,
            active: postgres.pullRequestLinks.active,
            completion: postgres.pullRequestLinks.completion,
          })
          .from(postgres.pullRequestLinks)
          .innerJoin(
            postgres.pullRequests,
            and(
              eq(postgres.pullRequests.organisationId, postgres.pullRequestLinks.organisationId),
              eq(postgres.pullRequests.id, postgres.pullRequestLinks.pullRequestId),
            ),
          )
          .where(
            and(
              eq(postgres.pullRequestLinks.organisationId, organisationId),
              eq(postgres.pullRequestLinks.issueId, issueId),
              eq(postgres.pullRequests.repository, repository),
              eq(postgres.pullRequests.number, number),
            ),
          )
          .pipe(Effect.map(([row]) => row)),
      ),
    activity: (organisationId, issueId) =>
      withDb((db) =>
        db
          .select({ kind: postgres.issueActivity.kind })
          .from(postgres.issueActivity)
          .where(
            and(
              eq(postgres.issueActivity.organisationId, organisationId),
              eq(postgres.issueActivity.issueId, issueId),
            ),
          )
          .pipe(Effect.map((rows) => rows.map((row) => row.kind).sort())),
      ),
    deployments: (organisationId) =>
      withDb((db) =>
        db
          .select()
          .from(postgres.githubDeploymentStatuses)
          .where(eq(postgres.githubDeploymentStatuses.organisationId, organisationId))
          .pipe(
            Effect.map((rows) =>
              rows
                .map(
                  (row) =>
                    `${row.repository}:${row.deploymentId}:${row.statusId}:${row.state}:${row.environment}:${row.occurredAt.toISOString()}:${row.sha}`,
                )
                .sort(),
            ),
          ),
      ),
    failPullLinkActivity: async () => {
      await run(
        Effect.flatMap(Database, (db) =>
          db.execute(
            sql.raw(
              "CREATE OR REPLACE FUNCTION fail_pull_link_activity() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'forced pull link failure'; END $$",
            ),
          ),
        ).pipe(Effect.asVoid),
      );
      await run(
        Effect.flatMap(Database, (db) =>
          db.execute(
            sql.raw(
              "CREATE TRIGGER fail_pull_link_activity BEFORE INSERT ON issue_activity FOR EACH ROW WHEN (NEW.kind = 'pull-request.linked') EXECUTE FUNCTION fail_pull_link_activity()",
            ),
          ),
        ).pipe(Effect.asVoid),
      );
      return () =>
        run(
          Effect.flatMap(Database, (db) =>
            db.execute(sql.raw("DROP TRIGGER fail_pull_link_activity ON issue_activity")),
          ).pipe(Effect.asVoid),
        );
    },
  };
}

function sqliteHarness(path: string): Harness {
  const published: string[] = [];
  const publish = (payload: string) => Effect.sync(() => void published.push(payload));
  const selected = (db: SqliteDatabase) =>
    SelectedDatabase.of({ backend: "sqlite", ...sqliteIssueActivity(db, publish) });
  const withDb = <A>(use: (db: SqliteDatabase) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  const seed = (db: SqliteDatabase) =>
    Effect.gen(function* () {
      const data = fixture();
      yield* db.insert(sqlite.organisations).values(data.organisations);
      yield* db.insert(sqlite.users).values(data.users);
      yield* db.insert(sqlite.projects).values(data.projectRows);
      yield* db
        .insert(sqlite.states)
        .values(data.stateRows.map((row) => ({ ...row, ...workflowStateNameValues(row) })));
      yield* db.insert(sqlite.issues).values(
        data.issueRows.map((row) => ({
          ...row,
          ...issueTextValues({ title: row.title, summary: row.summary }),
        })),
      );
      yield* db.insert(sqlite.issueAliases).values(data.aliases);
      yield* db.insert(sqlite.projectRepositories).values(data.repositories);
      return data;
    });
  return {
    moveToUnmappedProject: (data, scoped) =>
      withDb((db) =>
        Effect.gen(function* () {
          yield* db
            .update(sqlite.organisations)
            .set({ initiativeAccessMode: scoped ? "scoped" : "organisation" })
            .where(eq(sqlite.organisations.id, data.org));
          yield* db
            .update(sqlite.issues)
            .set({ projectId: data.projects.api, stateId: data.states.apiTodo })
            .where(eq(sqlite.issues.id, data.issues.child));
        }),
      ),
    seed: () => withDb(seed),
    observe: (organisationId, pull) =>
      withDb((db) =>
        Effect.provideService(
          recordPullRequestEvent(webhookOf(pull), organisationId),
          SelectedDatabase,
          selected(db),
        ),
      ),
    deploy: (organisationId, repository, deploymentId, statusId, status) =>
      withDb((db) =>
        Effect.provideService(
          recordDeploymentEvent(
            deploymentOf(repository, deploymentId, statusId, status),
            organisationId,
          ),
          SelectedDatabase,
          selected(db),
        ),
      ),
    issue: (issueId) =>
      withDb((db) =>
        db
          .select({
            stateId: sqlite.issues.stateId,
            readyForAgents: sqlite.issues.readyForAgents,
            version: sqlite.issues.version,
          })
          .from(sqlite.issues)
          .where(eq(sqlite.issues.id, issueId))
          .pipe(Effect.map(([row]) => row!)),
      ),
    pulls: (organisationId) =>
      withDb((db) =>
        db
          .select({
            repository: sqlite.pullRequests.repository,
            number: sqlite.pullRequests.number,
            state: sqlite.pullRequests.state,
          })
          .from(sqlite.pullRequests)
          .where(eq(sqlite.pullRequests.organisationId, organisationId))
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => `${row.repository}#${row.number}:${row.state}`).sort(),
            ),
          ),
      ),
    link: (organisationId, repository, number, issueId) =>
      withDb((db) =>
        db
          .select({
            kind: sqlite.pullRequestLinks.kind,
            active: sqlite.pullRequestLinks.active,
            completion: sqlite.pullRequestLinks.completion,
          })
          .from(sqlite.pullRequestLinks)
          .innerJoin(
            sqlite.pullRequests,
            and(
              eq(sqlite.pullRequests.organisationId, sqlite.pullRequestLinks.organisationId),
              eq(sqlite.pullRequests.id, sqlite.pullRequestLinks.pullRequestId),
            ),
          )
          .where(
            and(
              eq(sqlite.pullRequestLinks.organisationId, organisationId),
              eq(sqlite.pullRequestLinks.issueId, issueId),
              eq(sqlite.pullRequests.repository, repository),
              eq(sqlite.pullRequests.number, number),
            ),
          )
          .pipe(Effect.map(([row]) => row)),
      ),
    activity: (organisationId, issueId) =>
      withDb((db) =>
        db
          .select({ kind: sqlite.issueActivity.kind })
          .from(sqlite.issueActivity)
          .where(
            and(
              eq(sqlite.issueActivity.organisationId, organisationId),
              eq(sqlite.issueActivity.issueId, issueId),
            ),
          )
          .pipe(Effect.map((rows) => rows.map((row) => row.kind).sort())),
      ),
    deployments: (organisationId) =>
      withDb((db) =>
        db
          .select()
          .from(sqlite.githubDeploymentStatuses)
          .where(eq(sqlite.githubDeploymentStatuses.organisationId, organisationId))
          .pipe(
            Effect.map((rows) =>
              rows
                .map(
                  (row) =>
                    `${row.repository}:${row.deploymentId}:${row.statusId}:${row.state}:${row.environment}:${row.occurredAt.toISOString()}:${row.sha}`,
                )
                .sort(),
            ),
          ),
      ),
    published: () => [...published],
    failPullLinkActivity: async () => {
      await withDb((db) =>
        db.run(
          sql.raw(
            "CREATE TRIGGER fail_pull_link_activity BEFORE INSERT ON issue_activity WHEN NEW.kind = 'pull-request.linked' BEGIN SELECT RAISE(ABORT, 'forced pull link failure'); END",
          ),
        ),
      );
      return () =>
        withDb((db) => db.run(sql.raw("DROP TRIGGER fail_pull_link_activity")).pipe(Effect.asVoid));
    },
  };
}

function engineTests(current: () => Harness) {
  for (const scoped of [true, false]) {
    test(`${scoped ? "preserves" : "unlinks"} dropped references outside current project mappings in ${scoped ? "scoped" : "organisation"} mode`, async () => {
      const harness = current();
      const data = await harness.seed();
      const start = base();
      const pull = {
        number: 11,
        repository: "example/app",
        title: "Mention WEB-1 and WEB-2",
        updated: start,
      };
      await harness.observe(data.org, observed(pull));
      await harness.moveToUnmappedProject(data, scoped);
      const beforeIssue = await harness.issue(data.issues.child);
      const beforePublished = harness.published?.().length;
      await harness.observe(
        data.org,
        observed({ ...pull, title: "Unrelated", updated: start + minute }),
      );
      expect(await harness.link(data.org, "example/app", 11, data.issues.child)).toEqual({
        kind: "mentions",
        active: scoped,
        completion: "none",
      });
      expect(await harness.activity(data.org, data.issues.child)).toEqual(
        scoped ? ["pull-request.linked"] : ["pull-request.linked", "pull-request.unlinked"],
      );
      expect(await harness.issue(data.issues.child)).toEqual(beforeIssue);
      expect(await harness.link(data.org, "example/app", 11, data.issues.two)).toMatchObject({
        active: false,
      });
      expect(await harness.activity(data.org, data.issues.two)).toEqual([
        "pull-request.linked",
        "pull-request.unlinked",
      ]);
      if (beforePublished !== undefined && harness.published) {
        expect(harness.published().length - beforePublished).toBe(scoped ? 1 : 2);
      }
    });
  }

  test("records a merged pull request, completes its closing issue and derives the tracker", async () => {
    const harness = current();
    const data = await harness.seed();
    const merged = base() + minute;
    await harness.observe(
      data.org,
      observed({
        number: 1,
        repository: "example/app",
        title: "Fix WEB-1",
        merged,
        updated: merged,
      }),
    );
    expect(await harness.pulls(data.org)).toEqual(["example/app#1:merged"]);
    expect(await harness.link(data.org, "example/app", 1, data.issues.child)).toEqual({
      kind: "closes",
      active: true,
      completion: "completed",
    });
    expect(await harness.issue(data.issues.child)).toEqual({
      stateId: data.states.webDone,
      readyForAgents: false,
      version: 2,
    });
    expect(await harness.issue(data.issues.tracker)).toMatchObject({
      stateId: data.states.webDone,
    });
    expect(await harness.activity(data.org, data.issues.child)).toEqual([
      "issue.changed",
      "pull-request.linked",
    ]);
    expect(await harness.activity(data.org, data.issues.tracker)).toContain("issue.state-derived");
  });

  test("ignores stale and repeated observations and never reopens a merged pull request", async () => {
    const harness = current();
    const data = await harness.seed();
    const start = base();
    const open = { number: 2, repository: "example/app", title: "Mention WEB-2", updated: start };
    await harness.observe(data.org, observed(open));
    await harness.observe(data.org, observed(open));
    await harness.observe(
      data.org,
      observed({ ...open, title: "Older title", updated: start - minute }),
    );
    expect(await harness.activity(data.org, data.issues.two)).toEqual(["pull-request.linked"]);
    await harness.observe(
      data.org,
      observed({ ...open, state: "closed", merged: start + minute, updated: start + minute }),
    );
    await harness.observe(
      data.org,
      observed({ ...open, title: "Reopened", updated: start + 2 * minute }),
    );
    expect(await harness.pulls(data.org)).toEqual(["example/app#2:merged"]);
    expect(await harness.link(data.org, "example/app", 2, data.issues.two)).toEqual({
      kind: "mentions",
      active: true,
      completion: "none",
    });
    expect(await harness.issue(data.issues.two)).toEqual({
      stateId: data.states.webTodo,
      readyForAgents: false,
      version: 1,
    });
  });

  test("links aliases and leaves trackers, archived, terminal and unmapped work alone", async () => {
    const harness = current();
    const data = await harness.seed();
    const merged = base() + minute;
    await harness.observe(
      data.org,
      observed({
        number: 3,
        repository: "example/api",
        title: "Closes LEGACY-7",
        merged,
        updated: merged,
      }),
    );
    await harness.observe(
      data.org,
      observed({
        number: 4,
        repository: "example/app",
        title: "Closes WEB-3",
        merged,
        updated: merged,
      }),
    );
    await harness.observe(
      data.org,
      observed({
        number: 5,
        repository: "example/old",
        title: "Fixes OLD-1",
        merged,
        updated: merged,
      }),
    );
    await harness.observe(
      data.org,
      observed({
        number: 6,
        repository: "example/app",
        title: "Closes WEB-4",
        merged,
        updated: merged,
      }),
    );
    await harness.observe(
      data.org,
      observed({
        number: 7,
        repository: "example/unmapped",
        title: "Closes WEB-2",
        merged,
        updated: merged,
      }),
    );
    await harness.observe(
      data.org,
      observed({
        number: 8,
        repository: "example/app",
        title: "Closes FOR-1",
        merged,
        updated: merged,
      }),
    );
    expect(await harness.link(data.org, "example/api", 3, data.issues.aliased)).toEqual({
      kind: "closes",
      active: true,
      completion: "completed",
    });
    expect(await harness.issue(data.issues.aliased)).toMatchObject({
      stateId: data.states.apiDone,
    });
    expect(await harness.link(data.org, "example/app", 4, data.issues.tracker)).toMatchObject({
      completion: "skippedTracker",
    });
    expect(await harness.link(data.org, "example/old", 5, data.issues.archived)).toMatchObject({
      completion: "skippedArchived",
    });
    expect(await harness.issue(data.issues.archived)).toMatchObject({
      stateId: data.states.oldTodo,
    });
    expect(await harness.link(data.org, "example/app", 6, data.issues.canceled)).toMatchObject({
      completion: "skippedTerminal",
    });
    expect(await harness.issue(data.issues.canceled)).toMatchObject({
      stateId: data.states.webCanceled,
    });
    expect(await harness.pulls(data.org)).toEqual([
      "example/api#3:merged",
      "example/app#4:merged",
      "example/app#6:merged",
      "example/app#8:merged",
      "example/old#5:merged",
    ]);
    expect(await harness.link(data.org, "example/app", 8, data.issues.foreign)).toBeUndefined();
    expect(await harness.issue(data.issues.foreign)).toMatchObject({
      stateId: data.states.foreignTodo,
    });
  });

  test("keeps a dropped reference as an inactive link and records the unlink once", async () => {
    const harness = current();
    const data = await harness.seed();
    const start = base();
    const pull = { number: 9, repository: "example/app", title: "Mention WEB-2", updated: start };
    await harness.observe(data.org, observed(pull));
    await harness.observe(
      data.org,
      observed({ ...pull, title: "Unrelated", updated: start + minute }),
    );
    await harness.observe(
      data.org,
      observed({ ...pull, title: "Still unrelated", updated: start + 2 * minute }),
    );
    expect(await harness.link(data.org, "example/app", 9, data.issues.two)).toEqual({
      kind: "mentions",
      active: false,
      completion: "none",
    });
    expect(await harness.activity(data.org, data.issues.two)).toEqual([
      "pull-request.linked",
      "pull-request.unlinked",
    ]);
  });

  test("records each deployment status once for mapped repositories", async () => {
    const harness = current();
    const data = await harness.seed();
    await harness.deploy(data.org, "example/app", 10, 100);
    await harness.deploy(data.org, "example/app", 10, 100);
    await harness.deploy(data.org, "example/unmapped", 11, 110);
    expect(await harness.deployments(data.org)).toEqual([
      `example/app:10:100:success:production:2026-12-01T10:00:00.000Z:${"a".repeat(40)}`,
    ]);
  });

  test("keeps deployment mapping tenant-specific, includes archived projects and preserves status fields", async () => {
    const harness = current();
    const data = await harness.seed();
    await harness.deploy(data.foreignOrg, "example/api", 12, 120);
    await harness.deploy(data.org.toUpperCase(), "EXAMPLE/OLD", 13, 130, {
      environment: "preview",
      created_at: "2026-12-01T10:00:00.123Z",
    });
    await harness.deploy(data.org, "example/old", 13, 130, { environment: "changed" });
    await harness.deploy(data.org, "example/old", 13, 131);
    expect(await harness.deployments(data.foreignOrg)).toEqual([]);
    expect(await harness.deployments(data.org)).toEqual([
      `example/old:13:130:success:preview:2026-12-01T10:00:00.123Z:${"a".repeat(40)}`,
      `example/old:13:131:success:production:2026-12-01T10:00:00.000Z:${"a".repeat(40)}`,
    ]);
  });

  test("rolls back the pull request, its links and any completion when activity fails", async () => {
    const harness = current();
    const data = await harness.seed();
    const before = harness.published?.();
    const restore = await harness.failPullLinkActivity();
    try {
      const merged = base() + minute;
      await expect(
        harness.observe(
          data.org,
          observed({
            number: 10,
            repository: "example/app",
            title: "Closes WEB-2",
            merged,
            updated: merged,
          }),
        ),
      ).rejects.toBeDefined();
    } finally {
      await restore();
    }
    expect(await harness.pulls(data.org)).toEqual([]);
    expect(await harness.link(data.org, "example/app", 10, data.issues.two)).toBeUndefined();
    expect(await harness.issue(data.issues.two)).toEqual({
      stateId: data.states.webTodo,
      readyForAgents: false,
      version: 1,
    });
    expect(await harness.activity(data.org, data.issues.two)).toEqual([]);
    expect(harness.published?.()).toEqual(before);
  });
}

describe.skipIf(!testDatabase)("GitHub event writes on a fresh PostgreSQL database", () => {
  let database: PostgresDatabase;
  let harness: Harness;
  beforeAll(async () => {
    database = await isolatedDatabase("github_event_writes");
    harness = postgresHarness(database);
  });
  afterAll(async () => {
    await database.drop();
  });
  engineTests(() => harness);
});

describe("GitHub event writes on a migrated SQLite file", () => {
  let fixtureDb: Awaited<ReturnType<typeof isolatedSqliteDatabase>>;
  let harness: Harness;
  beforeAll(async () => {
    fixtureDb = await isolatedSqliteDatabase();
    harness = sqliteHarness(fixtureDb.path);
  });
  afterAll(async () => {
    await fixtureDb.drop();
  });
  engineTests(() => harness);
});
