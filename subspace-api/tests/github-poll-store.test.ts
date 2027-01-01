import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sqliteIssueActivity } from "../src/stores/issue-activity/sqlite";
import { generateKeyPairSync } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { Deferred, Effect, Layer, Redacted } from "effect";
import { Database, databaseLayer } from "../src/db";
import { SelectedDatabase } from "../src/db/selected";
import { openSqlite, type SqliteDatabase } from "../src/db/sqlite";
import * as sqlite from "../src/db/sqlite-schema";
import { GithubIntegration } from "../src/github";
import { githubConfig } from "../src/github-app";
import {
  GithubPollState,
  githubPollState,
  githubStatus,
  pollGitHub,
  pollGitHubPass,
} from "../src/github-poll";
import * as postgres from "../src/schema";
import { postgresGithubPollStore } from "../src/stores/github-poll/postgres";
import { sqliteGithubPollStore } from "../src/stores/github-poll/sqlite";
import type { isolatedDatabase } from "./entra-stack";
import { isolatedSqliteDatabase, withSqlite } from "./local-sqlite";

type PgDb = (typeof Database)["Service"];
type PostgresDatabase = Awaited<ReturnType<typeof isolatedDatabase>>;
type PollState = ReturnType<typeof githubPollState>;

const hour = 3600_000;
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ format: "pem", type: "pkcs1" }).toString();

function pollState(organisationId: string) {
  return githubPollState(
    githubConfig({
      GITHUB_ORGANISATION_ID: organisationId,
      GITHUB_APP_ID: "12",
      GITHUB_APP_INSTALLATION_ID: "34",
      GITHUB_APP_PRIVATE_KEY: pem,
    }),
  );
}

type Page = readonly unknown[] | "fail";

/** A synthetic GitHub client: each repository's pages in order, and a failing page where listed. */
function fakeGitHub(pages: Record<string, readonly Page[]>) {
  const calls: string[] = [];
  const client = {
    async pulls(repository: string, page: number) {
      calls.push(`${repository}:${page}`);
      const entries = pages[repository] ?? [];
      const entry = entries[page - 1];
      if (entry === "fail") throw new Error("GitHub unavailable");
      return { rows: [...(entry ?? [])], next: page < entries.length };
    },
  };
  return { client, calls };
}
type Client = ReturnType<typeof fakeGitHub>["client"];

/** A member of the organisation whose status is read; organisation mode gives the same counts to every member. */
const statusCaller = (organisationId: string) => ({
  id: crypto.randomUUID(),
  organisationId,
  role: "member" as const,
  agentRank: null,
  agentFleetId: null,
});

function pullRow(number: number, updatedAt: number) {
  return {
    number,
    title: `Pull ${number}`,
    body: null,
    user: { login: "ada" },
    head: { ref: `feature-${number}` },
    base: { ref: "main" },
    state: "open",
    draft: false,
    merged_at: null,
    closed_at: null,
    updated_at: new Date(updatedAt).toISOString(),
  };
}

type Fixture = { readonly org: string; readonly foreignOrg: string };

/**
 * One engine's database. Each test seeds its own organisations, so checkpoints and pull requests
 * from one test never reach another.
 */
type Harness = {
  readonly seed: () => Promise<Fixture>;
  readonly poll: (organisationId: string, client: Client, state: PollState) => Promise<void>;
  readonly status: (state: PollState, organisationId: string) => Promise<Record<string, unknown>>;
  readonly checkpoint: (organisationId: string, repository: string) => Promise<number | null>;
  readonly advance: (
    organisationId: string,
    repository: string,
    observedThrough: Date,
  ) => Promise<void>;
  readonly pulls: (organisationId: string) => Promise<string[]>;
};

/** Fresh identifiers for the projects and users both seeders insert. */
function seedIds() {
  const id = () => crypto.randomUUID();
  return { lead: id(), foreignLead: id(), alpha: id(), beta: id(), archived: id(), foreign: id() };
}

function seedPostgres(db: PgDb) {
  return Effect.gen(function* () {
    const org = crypto.randomUUID();
    const foreignOrg = crypto.randomUUID();
    const plan = seedIds();
    yield* db.insert(postgres.organisations).values([
      { id: org, provider: "dev", externalId: `github-poll-${org}` },
      { id: foreignOrg, provider: "dev", externalId: `github-poll-${foreignOrg}` },
    ]);
    yield* db.insert(postgres.users).values([
      {
        id: plan.lead,
        organisationId: org,
        subject: `${plan.lead}@example.com`,
        displayName: "Ada Lead",
      },
      {
        id: plan.foreignLead,
        organisationId: foreignOrg,
        subject: `${plan.foreignLead}@example.com`,
        displayName: "Sam Foreign",
      },
    ]);
    yield* db.insert(postgres.projects).values([
      {
        id: plan.alpha,
        organisationId: org,
        key: "ALP",
        name: "Alpha",
        leadId: plan.lead,
        createdByUserId: plan.lead,
        defaultStateId: crypto.randomUUID(),
      },
      {
        id: plan.beta,
        organisationId: org,
        key: "BET",
        name: "Beta",
        leadId: plan.lead,
        createdByUserId: plan.lead,
        defaultStateId: crypto.randomUUID(),
      },
      {
        id: plan.archived,
        organisationId: org,
        key: "OLD",
        name: "Archived",
        leadId: plan.lead,
        createdByUserId: plan.lead,
        defaultStateId: crypto.randomUUID(),
        archivedAt: new Date(),
      },
      {
        id: plan.foreign,
        organisationId: foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: plan.foreignLead,
        createdByUserId: plan.foreignLead,
        defaultStateId: crypto.randomUUID(),
      },
    ]);
    yield* db.insert(postgres.projectRepositories).values([
      { organisationId: org, projectId: plan.alpha, repository: "example/one" },
      { organisationId: org, projectId: plan.alpha, repository: "example/shared" },
      { organisationId: org, projectId: plan.beta, repository: "example/shared" },
      { organisationId: org, projectId: plan.archived, repository: "example/archived" },
      { organisationId: foreignOrg, projectId: plan.foreign, repository: "example/foreign" },
    ]);
    return { org, foreignOrg } satisfies Fixture;
  });
}

function seedSqlite(db: SqliteDatabase) {
  return Effect.gen(function* () {
    const org = crypto.randomUUID();
    const foreignOrg = crypto.randomUUID();
    const plan = seedIds();
    yield* db.insert(sqlite.organisations).values([
      { id: org, provider: "dev", externalId: `github-poll-${org}` },
      { id: foreignOrg, provider: "dev", externalId: `github-poll-${foreignOrg}` },
    ]);
    yield* db.insert(sqlite.users).values([
      {
        id: plan.lead,
        organisationId: org,
        subject: `${plan.lead}@example.com`,
        displayName: "Ada Lead",
      },
      {
        id: plan.foreignLead,
        organisationId: foreignOrg,
        subject: `${plan.foreignLead}@example.com`,
        displayName: "Sam Foreign",
      },
    ]);
    yield* db.insert(sqlite.projects).values([
      {
        id: plan.alpha,
        organisationId: org,
        key: "ALP",
        name: "Alpha",
        leadId: plan.lead,
        createdByUserId: plan.lead,
        defaultStateId: crypto.randomUUID(),
      },
      {
        id: plan.beta,
        organisationId: org,
        key: "BET",
        name: "Beta",
        leadId: plan.lead,
        createdByUserId: plan.lead,
        defaultStateId: crypto.randomUUID(),
      },
      {
        id: plan.archived,
        organisationId: org,
        key: "OLD",
        name: "Archived",
        leadId: plan.lead,
        createdByUserId: plan.lead,
        defaultStateId: crypto.randomUUID(),
        archivedAt: new Date(),
      },
      {
        id: plan.foreign,
        organisationId: foreignOrg,
        key: "FOR",
        name: "Foreign",
        leadId: plan.foreignLead,
        createdByUserId: plan.foreignLead,
        defaultStateId: crypto.randomUUID(),
      },
    ]);
    yield* db.insert(sqlite.projectRepositories).values([
      { organisationId: org, projectId: plan.alpha, repository: "example/one" },
      { organisationId: org, projectId: plan.alpha, repository: "example/shared" },
      { organisationId: org, projectId: plan.beta, repository: "example/shared" },
      { organisationId: org, projectId: plan.archived, repository: "example/archived" },
      { organisationId: foreignOrg, projectId: plan.foreign, repository: "example/foreign" },
    ]);
    return { org, foreignOrg } satisfies Fixture;
  });
}

test("closing the poller's scope interrupts its in-flight GitHub request", () =>
  withSqlite((db) =>
    Effect.gen(function* () {
      const { org } = yield* seedSqlite(db);
      const settings = githubConfig({ GITHUB_ORGANISATION_ID: org });
      const started = yield* Deferred.make<string>();
      let aborted = false;
      const client = {
        async requestEvidence() {
          throw new Error("No active requests.");
        },
        async installedRepositories() {
          throw new Error("Polling does not check installation permissions.");
        },
        pulls(repository: string, _page: number, signal: AbortSignal) {
          signal.addEventListener(
            "abort",
            () => {
              aborted = true;
            },
            { once: true },
          );
          Effect.runSync(Deferred.succeed(started, repository));
          return new Promise<never>(() => {});
        },
      };
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* pollGitHub(settings);
          expect(yield* Deferred.await(started)).toMatch(/^example\/(?:one|shared)$/u);
        }),
      ).pipe(
        Effect.provideService(GithubIntegration, { secret: Redacted.make(""), client }),
        Effect.provideService(GithubPollState, githubPollState(settings)),
        Effect.provideService(SelectedDatabase, {
          backend: "sqlite",
          ...sqliteIssueActivity(db, () => Effect.void),
        }),
      );
      expect(aborted).toBe(true);
    }),
  ));

function postgresHarness(database: PostgresDatabase): Harness {
  const layer = databaseLayer(database.url, 4);
  const run = <A>(effect: Effect.Effect<A, unknown, Database | SelectedDatabase>) =>
    Effect.runPromise(effect.pipe(Effect.provide(layer)));
  const withDb = <A>(use: (db: PgDb) => Effect.Effect<A, unknown>) =>
    run(Effect.flatMap(Database, use));
  return {
    seed: () => withDb(seedPostgres),
    poll: (organisationId, client, state) => run(pollGitHubPass(state, organisationId, client)),
    status: (state, organisationId) =>
      Effect.runPromise(
        githubStatus(statusCaller(organisationId)).pipe(
          Effect.provide(Layer.merge(layer, Layer.succeed(GithubPollState, state))),
        ),
      ),
    checkpoint: async (organisationId, repository) => {
      const rows = await withDb((db) =>
        db
          .select()
          .from(postgres.githubPollCheckpoints)
          .where(
            and(
              eq(postgres.githubPollCheckpoints.organisationId, organisationId),
              eq(postgres.githubPollCheckpoints.repository, repository),
            ),
          ),
      );
      return rows[0]?.observedThrough.valueOf() ?? null;
    },
    advance: (organisationId, repository, observedThrough) =>
      withDb((db) =>
        postgresGithubPollStore(db).advanceCheckpoint(organisationId, repository, observedThrough),
      ),
    pulls: async (organisationId) => {
      const rows = await withDb((db) =>
        db
          .select({
            repository: postgres.pullRequests.repository,
            number: postgres.pullRequests.number,
          })
          .from(postgres.pullRequests)
          .where(eq(postgres.pullRequests.organisationId, organisationId)),
      );
      return rows.map(({ repository, number }) => `${repository}#${number}`).sort();
    },
  };
}

function selectedSqlite(db: SqliteDatabase) {
  return SelectedDatabase.of({
    backend: "sqlite",
    ...sqliteIssueActivity(db, () => Effect.void),
  });
}

function sqliteHarness(path: string): Harness {
  const withDb = <A>(use: (db: SqliteDatabase) => Effect.Effect<A, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(path), use)));
  return {
    seed: () => withDb(seedSqlite),
    poll: (organisationId, client, state) =>
      withDb((db) =>
        Effect.provideService(
          pollGitHubPass(state, organisationId, client),
          SelectedDatabase,
          selectedSqlite(db),
        ),
      ),
    status: (state, organisationId) =>
      withDb((db) =>
        Effect.provideService(
          Effect.provideService(githubStatus(statusCaller(organisationId)), GithubPollState, state),
          SelectedDatabase,
          selectedSqlite(db),
        ),
      ),
    checkpoint: async (organisationId, repository) => {
      const rows = await withDb((db) =>
        db
          .select()
          .from(sqlite.githubPollCheckpoints)
          .where(
            and(
              eq(sqlite.githubPollCheckpoints.organisationId, organisationId),
              eq(sqlite.githubPollCheckpoints.repository, repository),
            ),
          ),
      );
      return rows[0]?.observedThrough.valueOf() ?? null;
    },
    advance: (organisationId, repository, observedThrough) =>
      withDb((db) =>
        sqliteGithubPollStore(db).advanceCheckpoint(organisationId, repository, observedThrough),
      ),
    pulls: async (organisationId) => {
      const rows = await withDb((db) =>
        db
          .select({
            repository: sqlite.pullRequests.repository,
            number: sqlite.pullRequests.number,
          })
          .from(sqlite.pullRequests)
          .where(eq(sqlite.pullRequests.organisationId, organisationId)),
      );
      return rows.map(({ repository, number }) => `${repository}#${number}`).sort();
    },
  };
}

function pollStoreTests(current: () => Harness) {
  test("canonicalises configured UUIDs for polling, checkpoints and error bookkeeping", async () => {
    const harness = current();
    const { org } = await harness.seed();
    const state = pollState(org.toUpperCase());
    expect(state.organisationId).toBe(org);
    const configuredOrg = state.organisationId!;
    const newest = Date.now() - hour;
    const github = fakeGitHub({ "example/one": [[pullRow(20, newest)]] });
    await harness.poll(configuredOrg, github.client, state);
    expect(github.calls.sort()).toEqual(["example/one:1", "example/shared:1"]);
    expect(await harness.pulls(org)).toEqual(["example/one#20"]);
    expect(await harness.checkpoint(org, "example/one")).toBe(newest);
    await harness.poll(configuredOrg, fakeGitHub({ "example/one": ["fail"] }).client, state);
    expect(await harness.status(state, org)).toMatchObject({
      configured: true,
      lastPollStartedAt: expect.any(String),
      lastPollFinishedAt: expect.any(String),
      lastPollErrorCount: 1,
      totalErrorCount: 1,
    });
    expect(await harness.checkpoint(org, "example/one")).toBe(newest);
  });

  test("polls each active mapping once and skips archived and other organisations' mappings", async () => {
    const harness = current();
    const { org } = await harness.seed();
    const github = fakeGitHub({
      "example/one": [[pullRow(1, Date.now() - hour)]],
      "example/shared": [[pullRow(2, Date.now() - hour)]],
      "example/archived": [[pullRow(3, Date.now() - hour)]],
      "example/foreign": [[pullRow(4, Date.now() - hour)]],
    });
    await harness.poll(org, github.client, pollState(org));
    expect(github.calls.sort()).toEqual(["example/one:1", "example/shared:1"]);
    expect(await harness.pulls(org)).toEqual(["example/one#1", "example/shared#2"]);
  });

  test("reads every page and checkpoints the newest update it observed", async () => {
    const harness = current();
    const { org } = await harness.seed();
    const newest = Date.now() - hour;
    const github = fakeGitHub({
      "example/one": [
        [pullRow(3, newest), pullRow(2, newest - hour)],
        [pullRow(1, newest - 2 * hour)],
      ],
    });
    await harness.poll(org, github.client, pollState(org));
    expect(github.calls.filter((call) => call.startsWith("example/one:"))).toEqual([
      "example/one:1",
      "example/one:2",
    ]);
    expect(await harness.pulls(org)).toEqual(["example/one#1", "example/one#2", "example/one#3"]);
    expect(await harness.checkpoint(org, "example/one")).toBe(newest);
  });

  test("keeps the pulls it read but leaves the checkpoint where it was when a page fails", async () => {
    const harness = current();
    const { org } = await harness.seed();
    const state = pollState(org);
    const first = Date.now() - 3 * hour;
    await harness.poll(org, fakeGitHub({ "example/one": [[pullRow(4, first)]] }).client, state);
    expect(await harness.checkpoint(org, "example/one")).toBe(first);
    await harness.poll(
      org,
      fakeGitHub({ "example/one": [[pullRow(5, Date.now() - hour)], "fail"] }).client,
      state,
    );
    expect(await harness.pulls(org)).toEqual(["example/one#4", "example/one#5"]);
    expect(await harness.checkpoint(org, "example/one")).toBe(first);
    expect(await harness.status(state, org)).toMatchObject({
      lastPollErrorCount: 1,
      totalErrorCount: 1,
      lastErrorCategory: "repositoryPollFailed",
    });
  });

  test("replays that return older pulls cannot move the checkpoint backwards", async () => {
    const harness = current();
    const { org } = await harness.seed();
    const state = pollState(org);
    const newest = Date.now() - hour;
    await harness.poll(org, fakeGitHub({ "example/one": [[pullRow(6, newest)]] }).client, state);
    await harness.poll(
      org,
      fakeGitHub({ "example/one": [[pullRow(7, newest - 4 * hour)]] }).client,
      state,
    );
    expect(await harness.pulls(org)).toEqual(["example/one#6"]);
    expect(await harness.checkpoint(org, "example/one")).toBe(newest);
    await harness.poll(org, fakeGitHub({ "example/one": [[pullRow(6, newest)]] }).client, state);
    expect(await harness.checkpoint(org, "example/one")).toBe(newest);
    await harness.advance(org, "example/one", new Date(newest - hour));
    expect(await harness.checkpoint(org, "example/one")).toBe(newest);
    await harness.advance(org, "example/one", new Date(newest + hour));
    expect(await harness.checkpoint(org, "example/one")).toBe(newest + hour);
  });

  test("reports status only for the organisation that owns the poll state", async () => {
    const harness = current();
    const { org, foreignOrg } = await harness.seed();
    const state = pollState(org);
    await harness.poll(
      org,
      fakeGitHub({ "example/one": [[pullRow(8, Date.now() - hour)]] }).client,
      state,
    );
    expect(await harness.status(state, org)).toMatchObject({
      configured: true,
      repositoryCount: 3,
      pullRequestCount: 1,
      lastErrorCategory: null,
      lastPollErrorCount: 0,
      totalErrorCount: 0,
    });
    expect(await harness.status(state, org)).toMatchObject({
      lastPollStartedAt: expect.any(String),
      lastPollFinishedAt: expect.any(String),
    });
    expect(await harness.status(state, foreignOrg)).toMatchObject({
      configured: false,
      lastPollStartedAt: null,
      lastPollFinishedAt: null,
      repositoryCount: 1,
      pullRequestCount: 0,
    });
  });
}

describe.skipIf(!process.env.TEST_DATABASE_URL)(
  "GitHub poll store on a fresh PostgreSQL database",
  () => {
    let database: PostgresDatabase;
    let harness: Harness;
    beforeAll(async () => {
      database = await (await import("./entra-stack")).isolatedDatabase("github_poll");
      harness = postgresHarness(database);
    });
    afterAll(async () => {
      await database.drop();
    });
    pollStoreTests(() => harness);
  },
);

describe("GitHub poll store on a migrated SQLite file", () => {
  let fixture: Awaited<ReturnType<typeof isolatedSqliteDatabase>>;
  let harness: Harness;
  beforeAll(async () => {
    fixture = await isolatedSqliteDatabase();
    harness = sqliteHarness(fixture.path);
  });
  afterAll(async () => {
    await fixture.drop();
  });
  pollStoreTests(() => harness);

  /** One connection to the shared file, for a test that changes what it does. */
  const withShared = (work: (db: SqliteDatabase) => Effect.Effect<void, unknown>) =>
    Effect.runPromise(Effect.scoped(Effect.flatMap(openSqlite(fixture.path), work)));
  const failures = (db: SqliteDatabase, org: string) =>
    db
      .select()
      .from(sqlite.githubPollFailures)
      .where(eq(sqlite.githubPollFailures.organisationId, org));

  test("a failed pull save keeps the checkpoint and does not mark GitHub offline", () =>
    withShared((db) =>
      Effect.gen(function* () {
        const { org } = yield* seedSqlite(db);
        const store = sqliteGithubPollStore(db);
        const repository = "example/one";
        const updated = Date.now() - hour;
        const checkpoint = new Date(updated - hour);
        yield* store.advanceCheckpoint(org, repository, checkpoint);
        yield* db.run(sql`create temp trigger reject_pull_save before insert on ${sqlite.pullRequests}
          begin select raise(abort, 'fixture rejected the pull save'); end`);
        const { client } = fakeGitHub({ [repository]: [[pullRow(20, updated)]] });
        const state = pollState(org);
        yield* pollGitHubPass(state, org, client).pipe(
          Effect.provideService(SelectedDatabase, selectedSqlite(db)),
        );
        expect(state.lastErrors.get(org)).toBe(1);
        expect(yield* store.checkpoint(org, repository)).toEqual(checkpoint);
        expect(yield* failures(db, org)).toEqual([]);
      }),
    ));

  test("a repository with more pages than one pass reads is offline and keeps its checkpoint", () =>
    withShared((db) =>
      Effect.gen(function* () {
        const { org } = yield* seedSqlite(db);
        const store = sqliteGithubPollStore(db);
        const checkpoint = new Date(Date.now() - hour);
        yield* store.advanceCheckpoint(org, "example/one", checkpoint);
        const state = pollState(org);
        yield* pollGitHubPass(state, org, {
          pulls: async (repository, page) => ({
            rows: repository === "example/one" && page === 1 ? [pullRow(20, Date.now())] : [],
            next: repository === "example/one",
          }),
        }).pipe(Effect.provideService(SelectedDatabase, selectedSqlite(db)));
        expect(state.lastErrors.get(org)).toBe(1);
        expect(yield* store.checkpoint(org, "example/one")).toEqual(checkpoint);
        expect(yield* failures(db, org)).toMatchObject([
          { repository: "example/one", failure: "offline" },
        ]);
      }),
    ));
});
