import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { source, collection } from "./collection.mjs";
import { head, mergeBase, fixture, github, url, issue, page } from "./packet-fixture.mjs";

test("approved completion stops on stale, denied and uncertain writes", async () => {
  const home = mkdtempSync(join(tmpdir(), "plan-test-"));
  const initial = { id: crypto.randomUUID(), ...issue.state },
    done = { id: crypto.randomUUID(), name: "Done", type: "completed" };

  const state = { ...issue, state: initial, archivedAt: null, humanApproval: null };
  const todo = { id: crypto.randomUUID(), version: 1, text: "Verify", done: false };
  let records = [
    {
      id: "e1",
      version: 2,
      pullRequestUrl: url,
      commitSha: head,
      note: "Checks passed.",
      media: [],
    },
  ];
  const log = [];
  let mode = "ok";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      const path = pathname.slice(7);
      if (req.method !== "GET") {
        const body = await req.json();
        log.push([path, body]);
        if (path.endsWith("/evidence/for-pr")) {
          records = [{ ...body, id: "created", version: 1, mediaRevision: 0, media: [] }];
          return Response.json({}, { status: 504 });
        }
        if (mode === "deny") return Response.json({}, { status: 403 });
        if (path.endsWith("/" + todo.id) && body.version === todo.version) {
          todo.done = true;
          todo.version++;
          return mode === "lost" ? Response.json({}, { status: 503 }) : Response.json(todo);
        }
        if (
          path === "/issues/NAV-1" &&
          body.version === state.version &&
          body.stateId === done.id
        ) {
          state.state = done;
          state.version++;
          return Response.json(state);
        }
        return Response.json({}, { status: 409 });
      }
      if (path === "/me")
        return Response.json({ userId: "me", kind: "human", displayName: "Example" });
      if (path === "/decisions") return page();
      if (path === "/issues/NAV-1")
        return Response.json({ ...state, todoCounts: { total: 1, done: Number(todo.done) } });
      if (path.endsWith("/todos")) return page([todo]);
      if (path.endsWith("/workflow-states")) return page([initial, done]);
      if (path.endsWith("/evidence"))
        return Response.json({ items: records, nextCursor: null, guardedActorId: "me" });
      if (path.endsWith("/review-status"))
        return Response.json({ kind: "general", subject: url, revision: head, allMet: true });
      return fixture(mode, path);
    },
  });
  try {
    github(home);
    writeFileSync(join(home, "green-mode"), "yes");
    const { cli, revision } = collection(home);
    await cli({}, "add", revision);
    const run = (name, input) =>
      cli(
        {
          SUBSPACE_EVIDENCE_BIN: join(source, "../agent-skills/bin"),
          PATH: home + ":/bin:/usr/bin",
          SUBSPACE_TOKEN: "fixture",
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
        receipts: [
          {
            source: url,
            head,
            target: "main",
            mergeBase,
            requirement: "thermo",
            session: "fixture",
            independent: true,
            verdict: "clear",
            openFindings: [],
            decisionsRecorded: true,
          },
        ],
      },
    };
    const finish = (digest, todoIds = [todo.id]) =>
      run("complete-issue", {
        delivery,
        todoIds,
        ...(digest
          ? { approval: { digest, acceptanceVerified: true, closeBeforeMerge: true } }
          : {}),
      });
    expect(await finish(null, [])).toMatchObject({ status: "blocked" });
    const preview = await finish();
    expect(preview).toMatchObject({ status: "preview", blockers: [], steps: [] });
    state.version++;
    expect(await finish(preview.digest)).toMatchObject({ status: "blocked" });
    expect(log).toHaveLength(0);
    const fresh = await finish();
    mode = "deny";
    expect(await finish(fresh.digest)).toMatchObject({
      status: "stopped",
      steps: [{ status: "refused" }],
    });
    mode = "lost";
    expect(await finish(fresh.digest)).toMatchObject({
      status: "stopped",
      steps: [{ status: "observed" }],
    });
    expect(log).toHaveLength(2);
    expect(state.state).toEqual(initial);
    mode = "ok";
    records = [];
    const draft = {
      delivery,
      evidence: { title: "Verification", checks: "Tests passed", cards: [], agent: "Model 1" },
    };
    const proposal = await run("complete-issue", draft);
    expect(proposal).toMatchObject({ status: "preview" });
    const approval = { digest: proposal.digest, acceptanceVerified: true, closeBeforeMerge: true };
    expect(await run("complete-issue", { ...draft, approval })).toMatchObject({
      status: "blocked",
    });
    const observed = await run("complete-issue", {
      ...draft,
      approval: { ...approval, fixturesVerified: true },
    });
    expect(observed).toMatchObject({
      status: "stopped",
      steps: [{ action: "evidence", status: "observed" }],
    });
    expect(log.filter(([p]) => p.endsWith("/for-pr"))).toHaveLength(1);
    expect(state.state).toEqual(initial);
    const last = await finish(null, []);
    expect(await finish(last.digest, [])).toMatchObject({
      status: "completed",
      steps: [{ action: "close", status: "done" }],
    });
    expect(log.at(-1)).toEqual(["/issues/NAV-1", { stateId: done.id, version: 4 }]);
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 90000);
