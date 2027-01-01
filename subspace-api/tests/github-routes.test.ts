import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHmac } from "node:crypto";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import { Deferred, Effect, Fiber, Logger } from "effect";
import { TestClock } from "effect/testing";
import { SelectedDatabase } from "../src/db/selected";
import { saveEvent } from "../src/github";
import { entraTenant, isolatedDatabase, lockWaiters, startApi, testDatabase } from "./entra-stack";

const secret = "github-routes-fixture";
const repository = "example/routes";

type Api = Awaited<ReturnType<typeof startApi>>;

test("a GitHub event waits its turn without a connection, and is saved even if GitHub disconnects", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const now = { startImmediately: true };
      const events: string[] = [];
      const log = (event: string) => Effect.sync(() => void events.push(event));
      const tx = { execute: () => Effect.void };
      const db: EffectPgDatabase = Object.create({
        transaction: (work: (db: object) => Effect.Effect<unknown>) =>
          Effect.andThen(log("connected"), work(tx)),
      });
      const save = (event: Effect.Effect<unknown>) =>
        saveEvent(event).pipe(
          Effect.provideService(SelectedDatabase, { backend: "postgres", db }),
          Effect.forkChild(now),
        );
      const unlocked = yield* Deferred.make<void>();
      const first = yield* save(Effect.andThen(Deferred.await(unlocked), log("first")));
      const second = yield* save(log("second"));
      const disconnected = yield* Effect.forkChild(Fiber.interrupt(second), now);
      yield* log("unlocked");
      yield* Deferred.succeed(unlocked, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(disconnected);
      expect(events).toEqual(["connected", "unlocked", "first", "connected", "second"]);
    }),
  ));

test("a silent connection ends its turn and is logged, and the next event has its full time", () => {
  const logs: unknown[] = [];
  const begun = Deferred.makeUnsafe<void>();
  const save = (transaction: () => Effect.Effect<unknown>) =>
    saveEvent(Effect.void).pipe(
      Effect.provideService(SelectedDatabase, {
        backend: "postgres",
        db: Object.create({ transaction }) as EffectPgDatabase,
      }),
      Effect.forkChild({ startImmediately: true }),
    );
  return Effect.runPromise(
    Effect.gen(function* () {
      // As the driver waits for the answer to a BEGIN, before it sends the writes.
      const late: string[] = [];
      const silent = yield* save(() =>
        Effect.andThen(
          Effect.uninterruptible(Deferred.await(begun)),
          Effect.sync(() => late.push("written")),
        ),
      );
      const slow = yield* save(() => Effect.as(Effect.sleep("5 minutes"), "saved"));
      yield* Effect.forkChild(Fiber.interrupt(silent), { startImmediately: true });
      yield* TestClock.adjust("10 minutes");
      // The save may use all of its statement's ten minutes.
      const early = logs.length;
      yield* TestClock.adjust("1 minute");
      yield* TestClock.adjust("5 minutes");
      expect<unknown>(yield* Fiber.join(slow)).toBe("saved");
      expect(early).toBe(0);
      expect(logs).toEqual([["Database operation failed", { category: "UnexpectedError" }]]);
      expect(late).toEqual([]);
    }).pipe(
      Effect.provide(TestClock.layer()),
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            logs.push(message);
            // The connection answers at the worst moment: as the turn ends.
            Deferred.doneUnsafe(begun, Effect.void);
          }),
        ]),
      ),
    ),
  );
});

// Each PostgreSQL test creates and migrates a database, which a busy machine does slowly.
setDefaultTimeout(60_000);

describe.skipIf(!testDatabase)("GitHub routes on a PostgreSQL API", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
  let plain: Api;
  let github: Api;
  let admin: string;

  beforeAll(async () => {
    database = await isolatedDatabase("github_routes");
    tenant = await entraTenant();
    admin = await tenant.sign(crypto.randomUUID(), {
      name: "Ada Admin",
      email: "ada@example.com",
      roles: ["Subspace.Admin"],
    });
    plain = await startApi(database.url, tenant.env, tenant.fetchRemote);
    expect((await plain.call("/api/v1/me", admin)).status).toBe(200);
    const { rows } = await database.client.query<{ id: string }>("SELECT id FROM organisations");
    const organisationId = rows[0]!.id;
    github = await startApi(
      database.url,
      {
        ...tenant.env,
        ENTRA_ADMIN_ROLE: "Subspace.Admin",
        GITHUB_ORGANISATION_ID: organisationId,
        GITHUB_WEBHOOK_SECRET: secret,
      },
      tenant.fetchRemote,
    );
  });
  afterAll(async () => {
    await plain?.close();
    await github?.close();
    await database?.drop();
  });

  const webhook = (event: string, body: unknown, signed = true, signal?: AbortSignal) => {
    const raw = JSON.stringify(body);
    const signature = createHmac("sha256", secret).update(raw).digest("hex");
    return fetch(`${github.origin}/api/v1/integrations/github/webhook`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-github-event": event,
        ...(signed ? { "x-hub-signature-256": `sha256=${signature}` } : {}),
      },
      body: raw,
      signal,
    });
  };

  const pullRequest = (number: number, body: string | null) => ({
    repository: { full_name: repository },
    pull_request: {
      number,
      title: `Change ${number}`,
      body,
      user: { login: "example" },
      head: { ref: `change-${number}` },
      base: { ref: "main" },
      state: "open",
      draft: false,
      merged_at: null,
      closed_at: null,
      updated_at: new Date().toISOString(),
    },
  });

  test("the GitHub status reports the organisation's counts without a GitHub App", async () => {
    const response = await github.call("/api/v1/integrations/github/status", admin);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      configured: false,
      repositoryCount: 0,
      pullRequestCount: 0,
    });
  });

  test("repository settings, signed pull-request events and deployments reach the stored views", async () => {
    const created = await github.call("/api/v1/projects", admin, "POST", {
      key: "GIT",
      name: "GitHub routes",
    });
    expect(created.status).toBe(201);
    const project = await created.json();
    const linked = await github.call(`/api/v1/projects/${project.id}/repositories`, admin, "PUT", {
      version: project.version,
      repositories: [repository],
    });
    expect(linked.status).toBe(200);
    expect(await linked.json()).toMatchObject({
      items: [{ repository }],
    });
    const issueCreated = await github.call("/api/v1/issues", admin, "POST", {
      projectId: project.id,
      title: "Pull request issue",
      summary: "GitHub routes fixture",
    });
    expect(issueCreated.status).toBe(201);
    const issue = await issueCreated.json();

    await database.client.query(`
      create function require_event_budget() returns trigger language plpgsql as $$
      begin
        if current_setting('statement_timeout') <> '10min' then
          raise exception 'expected ten minutes for a GitHub event';
        end if;
        return null;
      end;
      $$;
      create trigger pull_budget before insert on github_pull_requests
        for each statement execute function require_event_budget();
      create trigger review_budget before insert on github_pull_reviews
        for each statement execute function require_event_budget();
      create trigger deployment_budget before insert on github_deployment_statuses
        for each statement execute function require_event_budget();
    `);
    expect((await webhook("pull_request", pullRequest(10, null), false)).status).toBe(401);
    expect(
      (await webhook("pull_request", pullRequest(10, `Fixes ${issue.identifier}`))).status,
    ).toBe(204);
    const pulls = await github.call(`/api/v1/issues/${issue.id}/pull-requests`, admin);
    expect(await pulls.json()).toMatchObject({
      items: [{ number: 10, referenceKind: "closes" }],
    });

    const review = {
      ...pullRequest(10, null),
      review: {
        id: 601,
        commit_id: "a".repeat(40),
        user: { login: "reviewer" },
        state: "approved",
        submitted_at: new Date().toISOString(),
      },
    };
    expect((await webhook("pull_request_review", review)).status).toBe(204);
    const { rows: reviews } = await database.client.query(
      "select review_id::int as id, verdict from github_pull_reviews",
    );
    expect(reviews).toEqual([{ id: 601, verdict: "approved" }]);

    const deployment = {
      repository: { full_name: repository },
      deployment: { id: 501, sha: "a".repeat(40), environment: "production" },
      deployment_status: { id: 701, state: "success", created_at: new Date().toISOString() },
    };
    expect((await webhook("deployment_status", deployment)).status).toBe(204);
    const statuses = await github.call(`/api/v1/projects/${project.id}/deployment-statuses`, admin);
    expect(await statuses.json()).toMatchObject({
      items: [{ repository, deploymentId: 501, statusId: 701, state: "success" }],
    });
    const status = await github.call("/api/v1/integrations/github/status", admin);
    expect(await status.json()).toMatchObject({ repositoryCount: 1, pullRequestCount: 1 });

    const deliver = (statusId: number, signal?: AbortSignal) =>
      webhook(
        "deployment_status",
        {
          ...deployment,
          deployment_status: { ...deployment.deployment_status, id: statusId },
        },
        true,
        signal,
      );
    const abort = new AbortController();
    const soon = () => AbortSignal.timeout(5_000);
    await database.client.query("begin");
    try {
      await database.client.query("select id from organisations for update");
      const disconnected = deliver(702, abort.signal).catch((error: unknown) => error);
      await lockWaiters(database.client, 1);
      abort.abort();
      expect(await disconnected).toMatchObject({ name: "AbortError" });
      // What saves nothing does not wait for the event that does.
      const comment = { ...review, review: { ...review.review, id: 602, state: "commented" } };
      expect((await webhook("ping", {}, true, soon())).status).toBe(204);
      expect((await webhook("pull_request_review", comment, true, soon())).status).toBe(204);
    } finally {
      await database.client.query("rollback");
    }

    // Events are saved in turn, so the disconnected one was saved before this one.
    expect((await deliver(703, soon())).status).toBe(204);
    const { rows } = await database.client.query(
      "select status_id::int as id from github_deployment_statuses where status_id > 701 order by 1",
    );
    expect(rows).toEqual([{ id: 702 }, { id: 703 }]);
  });
});
