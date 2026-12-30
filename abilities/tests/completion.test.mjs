import { test, expect } from "bun:test";
import { Effect, Schema } from "effect";
import { accountFor } from "../_subspace/client.ts";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { source, collection } from "./collection.mjs";
import { head, mergeBase, fixture, github, url, issue, page } from "./packet-fixture.mjs";

async function exercise(mode, check) {
  const home = mkdtempSync(join(tmpdir(), "completion-test-"));
  const initial = { id: crypto.randomUUID(), ...issue.state },
    done = { id: crypto.randomUUID(), name: "Done", type: "completed" };

  const state = { ...issue, state: initial, archivedAt: null, humanApproval: null };
  const todo = { id: crypto.randomUUID(), version: 1, text: "Verify", done: false };
  const todos = [todo, { ...todo, id: crypto.randomUUID(), text: "Publish" }];
  state.todos = todos;
  const unchanged = mode.startsWith("publish-existing");
  const profile = mode === "publish-profile";
  const switched = join(home, "switched");
  const foreign = [];
  let records =
    mode.startsWith("publish") && !unchanged
      ? []
      : [
          {
            id: "e1",
            title: unchanged ? "Verification" : "Test",
            mediaRevision: 0,
            version: 2,
            pullRequestUrl: url,
            commitSha: head,
            note: unchanged
              ? "**On behalf of Example (Model 1):**\n\nTests passed"
              : "Checks passed.",
            media: [],
          },
        ];
  const log = [];

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const path = pathname.slice(7);
      if (profile) {
        if (req.headers.get("authorization") !== "Bearer first") foreign.push(path);
        if (path === "/me") writeFileSync(switched, "yes");
      }
      if (req.method !== "GET") {
        const body = await req.json();
        log.push([path, body]);
        if (path.endsWith("/evidence/for-pr")) {
          if (unchanged) return Response.json({}, { status: mode.endsWith("deny") ? 409 : 504 });
          records = [{ ...body, id: "created", version: 1, mediaRevision: 0, media: [] }];
          return mode === "publish-lost"
            ? Response.json({}, { status: 504 })
            : Response.json(records[0]);
        }
        if (mode === "deny") return Response.json({}, { status: 403 });
        const todo = todos.find((t) => path.endsWith("/" + t.id));
        if (todo && body.version === todo.version) {
          todo.done = true;
          todo.version++;
          if (mode === "todo-base-drift") writeFileSync(join(home, "base-drift"), "yes");
          if (mode === "todo-head-drift")
            writeFileSync(join(home, "pr"), readFileSync(join(home, "moved")));
          if (mode === "change-record") records[0].version++;
          if (mode === "change-media") records[0].mediaRevision++;
          return mode === "lost" ? Response.json({}, { status: 503 }) : Response.json(todo);
        }
        if (
          path === "/issues/NAV-1" &&
          body.version === state.version &&
          body.stateId === done.id
        ) {
          state.state = done;
          state.version++;
          if (mode === "reopen") {
            todos[0].done = false;
            todos[0].version++;
          }
          if (mode === "thread-reopen")
            writeFileSync(join(home, "ok"), readFileSync(join(home, "unresolved")));
          if (mode === "failed-check") {
            const file = join(home, "green");
            const checks = JSON.parse(readFileSync(file, "utf8"));
            checks.check_runs[0].conclusion = "failure";
            writeFileSync(file, JSON.stringify(checks));
          }
          if (mode === "base-drift") writeFileSync(join(home, "base-drift"), "yes");
          if (mode === "pr-drift")
            writeFileSync(join(home, "pr"), readFileSync(join(home, "moved")));
          if (mode === "lost-close") return Response.json({}, { status: 503 });
          const drift = {
            "draft-change": { draft: true },
            "title-change": { title: "Unrelated work" },
            "body-change": { body: "Other changes" },
            "card-change": { body_html: '<img src="unexpected.png">' },
            "mergeability-change": { mergeable: false },
          }[mode];
          if (drift) {
            const file = join(home, "pr");
            writeFileSync(
              file,
              JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...drift }),
            );
          }
          return Response.json({
            ...state,
            todoCounts: { total: todos.length, done: todos.length },
          });
        }
        return Response.json({}, { status: 409 });
      }
      if (path === "/me")
        return Response.json({ userId: "me", kind: "human", displayName: "Example" });
      if (path === "/decisions") return page();
      if (path === "/issues/NAV-1")
        return Response.json({
          ...state,
          todos: log.length ? [...todos].reverse() : todos,
          todoCounts: { total: todos.length, done: todos.filter((t) => t.done).length },
        });
      if (path.endsWith("/todos")) return page(todos.slice(0, 1), "another");
      if (path.endsWith("/workflow-states")) return page([initial, done]);
      if (path.endsWith("/evidence"))
        return Response.json({ items: records, nextCursor: null, guardedActorId: "me" });
      if (path.endsWith("/review-status")) {
        // Independent edits between the final gate and the close must stop the write.
        if (log.length === 2 && mode === "late-todo") {
          todos[0].done = false;
          todos[0].version++;
        }
        if (log.length === 2 && mode === "late-evidence") records[0].mediaRevision++;
        return Response.json({
          kind: "general",
          subject: url,
          revision: head,
          allMet: mode !== "withdraw-review" || state.state !== done,
        });
      }
      return fixture(mode, path);
    },
  });
  try {
    github(home);
    if (profile) {
      mkdirSync(join(home, ".subspace/bin"), { recursive: true });
      writeFileSync(
        join(home, ".subspace/bin/subspace_token.mjs"),
        `
        import {existsSync} from "node:fs";
        export const loadSettings=()=>({apiUrl:${JSON.stringify(server.url.origin)}});
        export const accessToken=()=>existsSync(${JSON.stringify(switched)}) ? "second" : "first";
      `,
      );
    }
    if (mode === "fixtures") {
      const file = join(home, "pr");
      const pr = JSON.parse(readFileSync(file, "utf8"));
      pr.body_html =
        '<img src="https://github.com/example/navigation/blob/' +
        head +
        '/docs/changes/nav/evidence/nav.png?raw=true">';
      writeFileSync(file, JSON.stringify(pr));
      records[0].media = [{ sha256: createHash("sha256").update("fixture").digest("hex") }];
      const gh = join(home, "gh");
      writeFileSync(
        gh,
        readFileSync(gh, "utf8").replace(
          'case "$last" in',
          'case "$last" in\n */contents/docs/changes/nav/evidence/nav.png*) printf fixture;;',
        ),
      );
    }
    writeFileSync(join(home, "green-mode"), "yes");
    const { cli, revision } = collection(home);
    await cli({}, "add", revision);
    const run = (name, input) =>
      cli(
        {
          SUBSPACE_EVIDENCE_BIN: join(source, "../agent-skills/bin"),
          PATH: home + ":" + process.env.PATH,
          ...(profile ? {} : { SUBSPACE_TOKEN: "fixture" }),
          SUBSPACE_API_URL: server.url.origin,
          MODE: "ok",
        },
        "run",
        "example/" + name,
        "--input",
        JSON.stringify(input),
      );
    const delivery = {
      issue: "NAV-1",
      localChecksPassedAt: head,
      review: {
        repository: "example/navigation",
        pullRequest: 42,
        complete: true,
        receipts: ["thermo", "thermo-general", "thermo-test-suite"].map((requirement) => ({
          source: url,
          head,
          target: "main",
          mergeBase,
          requirement,
          session: requirement,
          independent: true,
          verdict: "clear",
          openFindings: [],
          decisionsRecorded: true,
        })),
      },
    };
    const input = {
      delivery,
      todoIds: todos.map((t) => t.id),
      ...(mode.startsWith("publish")
        ? {
            evidence: {
              title: "Verification",
              checks: "Tests passed",
              cards: [],
              agent: "Model 1",
            },
          }
        : {}),
    };
    if (mode === "publish-missing-card") {
      const file = join(home, "pr");
      const pr = JSON.parse(readFileSync(file, "utf8"));
      pr.body_html =
        '<img src="https://github.com/example/navigation/blob/' +
        head +
        '/docs/changes/map/evidence/x.png?raw=true">';
      writeFileSync(file, JSON.stringify(pr));
      const result = await run("complete-issue", input);
      expect(result.error.reason).toContain("exactly the listed fixture cards");
      expect(log).toHaveLength(0);
      return;
    }
    const preview = await run("complete-issue", input);
    expect(preview).toMatchObject({ status: "preview", blockers: [], steps: [] });
    expect(log).toHaveLength(0);
    const approval = {
      digest: preview.digest,
      acceptanceVerified: true,
      closeBeforeMerge: true,
      acceptNonAtomicClose: true,
    };
    const finish = (overrides = {}) => {
      if (profile) rmSync(switched, { force: true });
      return run("complete-issue", {
        ...input,
        approval: { ...approval, fixturesVerified: true },
        ...overrides,
      });
    };
    await check({ state, todos, log, finish, approval, done });
    expect(foreign).toEqual([]);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test("completion previews each unfinished item and refuses stale or missing approvals", async () => {
  await exercise("publish", async ({ state, finish, log, approval }) => {
    expect((await finish({ todoIds: [], approval: undefined })).status).toBe("blocked");
    expect((await finish({ approval })).status).toBe("blocked");
    const missingConsent = await finish({
      approval: { ...approval, fixturesVerified: true, acceptNonAtomicClose: undefined },
    });
    expect(JSON.stringify(missingConsent)).toContain("acceptNonAtomicClose");
    expect(log).toHaveLength(0);
    state.humanApproval = { allMet: false };
    expect((await finish()).status).toBe("blocked");
    state.humanApproval = null;
    state.version++;
    expect((await finish()).status).toBe("blocked");
    expect(log).toHaveLength(0);
  });
}, 30000);

test("one approval publishes evidence, completes both selected items and closes last", async () => {
  await exercise("publish", async ({ finish, log, todos, done }) => {
    const result = await finish();
    expect(result).toMatchObject({
      status: "completed",
      blockers: [],
      steps: ["evidence", ...todos.map((t) => "todo/" + t.id), "close"].map((action) => ({
        action,
        status: "done",
      })),
    });
    expect(log).toHaveLength(4);
    expect(log.at(-1)).toEqual(["/issues/NAV-1", { stateId: done.id, version: issue.version }]);
  });
}, 30000);

test("existing evidence needs no fixture approval", async () => {
  await exercise("ok", async ({ finish, approval }) => {
    expect((await finish({ approval })).status).toBe("completed");
  });
}, 30000);
test("existing fixture cards still need explicit inspection", async () => {
  await exercise("fixtures", async ({ finish, approval, log }) => {
    expect((await finish({ approval })).status).toBe("blocked");
    expect(log).toEqual([]);
  });
}, 30000);
test("nested tracker reads and evidence keep the authenticated session after a profile switch", async () => {
  await exercise("publish-profile", async ({ finish }) => {
    expect((await finish()).status).toBe("completed");
  });
}, 30000);
for (const [mode, count, status] of [
  ["publish-existing-deny", 1, "refused"],
  ["publish-existing-lost", 1, "uncertain"],
  ["deny", 1, "refused"],
  ["lost", 1, "observed"],
  ["publish-lost", 1, "observed"],
  ["lost-close", 3, "observed"],
  ["change-record", 2, "done"],
  ["change-media", 2, "done"],
  ["late-todo", 2, "done"],
  ["late-evidence", 2, "done"],
  ["todo-base-drift", 1, "done"],
  ["todo-head-drift", 1, "done"],
  ["reopen", 3, "observed"],
  ["withdraw-review", 3, "done"],
  ["failed-check", 3, "done"],
  ["thread-reopen", 3, "done"],
  ["pr-drift", 3, "done"],
  ["base-drift", 3, "done"],
  ["draft-change", 3, "done"],
  ["body-change", 3, "done"],
  ["title-change", 3, "done"],
  ["card-change", 3, "done"],
  ["mergeability-change", 3, "done"],
]) {
  test(
    "completion stops and reports " + mode + " without retries",
    async () => {
      await exercise(mode, async ({ finish, log, state, done }) => {
        const result = await finish();
        expect(result.status).toBe("stopped");
        expect(result.steps.at(-1).status).toBe(status);
        expect(log).toHaveLength(count);
        expect(state.state.id === done.id).toBe(count === 3);
      });
    },
    30000,
  );
}

test(
  "an empty evidence proposal cannot cure a PR card mismatch",
  () => exercise("publish-missing-card"),
  30000,
);

test("guarded writes pin the same account across an origin-local switch", async () => {
  const home = mkdtempSync(join(tmpdir(), "writer-test-"));
  const ids = join(home, "device");
  const writes = [];
  let change = false;
  const api = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.method === "GET") {
        if (change) writeFileSync(ids, "second");
        return Response.json({ userId: "me", kind: "human", displayName: "Pilot" });
      }
      writes.push(req.method);
      return Response.json(true);
    },
  });
  try {
    writeFileSync(ids, "first");
    writeFileSync(
      join(home, "subspace_token.mjs"),
      `
     import {readFileSync} from "node:fs";
     export const loadSettings=()=>({apiUrl:${JSON.stringify(api.url.origin)},provider:"pairing"});
     export function accessToken(){
       const kid=readFileSync(${JSON.stringify(ids)},"utf8");
       return Buffer.from(JSON.stringify({typ:"subspace-device+jwt",kid})).toString("base64url")+"."+crypto.randomUUID();
     }
   `,
    );
    const account = accountFor(Effect.fail({ _tag: "SecretMissing" }), home);
    const send = (actor) =>
      Effect.runPromise(
        Effect.result(
          account.send("PATCH", "/issues/NAV-1", {}, Schema.Boolean, {
            origin: api.url.origin,
            actor,
          }),
        ),
      );
    expect((await send("other"))._tag).toBe("Failure");
    expect((await send("me"))._tag).toBe("Success");
    change = true;
    expect((await send("me"))._tag).toBe("Failure");
    writeFileSync(ids, "first");
    const read = account.pinnedGet(
      { origin: api.url.origin, actor: "me" },
      "/issues/NAV-1",
      Schema.Unknown,
    );
    expect((await Effect.runPromise(Effect.result(read)))._tag).toBe("Failure");
    expect(writes).toEqual(["PATCH"]);
  } finally {
    api.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
