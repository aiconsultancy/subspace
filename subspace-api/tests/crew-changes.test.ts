import { afterAll, expect, test } from "bun:test";
import { Effect } from "effect";
import { changes, checkouts, filePatch } from "../src/crew-changes";

const requests: Request[] = [];
const replies: Response[] = [];
const gateway = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    requests.push(new Request(request.url, { method: request.method, headers: request.headers }));
    return replies.shift() ?? new Response(null, { status: 500 });
  },
});
afterAll(() => gateway.stop(true));

const access = { origin: gateway.url.origin, session: "test-read-session" };
const target = { captain: "example-ship", member: "worker" };
const options = { project: "portal", mode: "branch" };
const feature = { gateway: { features: [{ key: "api.crewDiffs", enabled: true }] } };
const git = { branch: "feat/docs", head: "abcd123", changedFiles: 1 };
const detail = {
  id: target.captain,
  available: true,
  crew: { partial: true },
  crewMembers: [
    {
      id: target.member,
      name: "Worker",
      contexts: [
        { project: null, git: { ...git, worktree: "/example", repository: "private" } },
        { project: "second", git: { ...git, error: "unavailable" } },
        { project: "third", git: null },
      ],
    },
  ],
};
const fingerprint = "a".repeat(32);
const file = {
  path: "a path/test#1.ts",
  previousPath: null,
  status: "added",
  additions: 2,
  deletions: 0,
  patch: "+line 1",
  patchNextPage: "more",
};
const snapshot = {
  ...options,
  ...git,
  ship: target.captain,
  member: target.member,
  fingerprint,
  unstable: false,
  base: null,
  total: 2,
  additions: 2,
  deletions: 0,
  files: [file],
  nextPage: "next",
};

test("a capable gateway returns only readable checkout labels and marks partial rosters", async () => {
  replies.push(Response.json(feature), Response.json(detail));
  const result = await Effect.runPromise(checkouts(access, target.captain));
  expect(result).toEqual({
    partial: true,
    items: [{ ...git, member: "worker", name: "Worker", project: null }],
  });
  expect(requests.slice(-2).map((r) => new URL(r.url).pathname)).toEqual([
    "/api/v1/fleet",
    "/api/v1/ships/example-ship",
  ]);
  for (const request of requests.slice(-2)) {
    expect(request.method).toBe("GET");
    expect(request.headers.get("authorization")).toBe("Bearer test-read-session");
  }
});

test("old and stale gateways do not report an empty working tree", async () => {
  replies.push(
    Response.json({ gateway: { features: [] } }),
    Response.json(feature),
    Response.json({ ...detail, detailStale: true }),
  );
  expect(await Effect.runPromise(Effect.flip(checkouts(access, target.captain)))).toMatchObject({
    status: 404,
  });
  expect(await Effect.runPromise(Effect.flip(checkouts(access, target.captain)))).toMatchObject({
    status: 503,
  });
});

test("a branch summary and its next patch page use an exact checkout and fingerprint", async () => {
  replies.push(
    Response.json({ ...snapshot, privateField: "omit" }),
    Response.json({ fingerprint, file: { ...file, patch: "+line 2" } }),
  );
  const result = await Effect.runPromise(changes(access, target, options));
  expect(result).not.toHaveProperty("privateField");
  expect(result.nextPage).toBe("next");
  const next = await Effect.runPromise(
    filePatch(access, target, {
      ...options,
      at: result.fingerprint,
      path: file.path,
      page: "more",
    }),
  );
  expect(next.file.patch).toBe("+line 2");
  const url = new URL(requests.at(-1)!.url);
  expect(url.pathname).toBe("/api/v1/ships/example-ship/crew/worker/diff/file");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ...options,
    at: fingerprint,
    path: file.path,
    page: "more",
  });
});

test("refuse mixed snapshots, incorrect identities, redirects and withdrawn access", async () => {
  replies.push(
    Response.json({ ...snapshot, unstable: true }),
    Response.json({ ...snapshot, member: "other" }),
    Response.json({ fingerprint: "b".repeat(32), file }),
    new Response(null, { status: 409 }),
    Response.redirect(gateway.url),
    new Response(null, { status: 403 }),
  );
  const summaryFailure = () => Effect.runPromise(Effect.flip(changes(access, target, options)));
  expect((await summaryFailure()).status).toBe(409);
  expect((await summaryFailure()).status).toBe(503);
  expect(
    (
      await Effect.runPromise(
        Effect.flip(filePatch(access, target, { ...options, at: fingerprint, path: file.path })),
      )
    ).status,
  ).toBe(409);
  expect((await summaryFailure()).status).toBe(409);
  expect((await summaryFailure()).status).toBe(503);
  expect((await summaryFailure()).status).toBe(403);
});
