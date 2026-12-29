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
const git = { fingerprint: "a".repeat(32), branch: "feat/docs", head: "abcd123", changedFiles: 1 };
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
  patchNextPage: "file+1",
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
  nextPage: "list+2",
};

test("a capable gateway returns only readable checkout labels and marks partial rosters", async () => {
  replies.push(Response.json(feature), Response.json(detail));
  const result = await Effect.runPromise(checkouts(access, target.captain));
  expect(result).toEqual({
    partial: true,
    items: [
      {
        branch: git.branch,
        head: git.head,
        changedFiles: git.changedFiles,
        member: "worker",
        name: "Worker",
        project: null,
      },
    ],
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
  for (const old of [{}, { gateway: {} }]) {
    replies.push(Response.json(old));
    expect(await Effect.runPromise(Effect.flip(checkouts(access, target.captain)))).toMatchObject({
      status: 404,
    });
  }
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

test("one incompatible project does not hide a readable default checkout", async () => {
  replies.push(
    Response.json(feature),
    Response.json({
      ...detail,
      crew: null,
      crewMembers: [
        {
          id: target.member,
          name: "Worker",
          contexts: [
            { git: { branch: git.branch, fingerprint } },
            { project: "?", git },
            { project: "legacy", git: { branch: git.branch, source: "gateway" } },
          ],
        },
      ],
    }),
  );
  expect(await Effect.runPromise(checkouts(access, target.captain))).toEqual({
    items: [
      {
        member: target.member,
        name: "Worker",
        project: null,
        branch: git.branch,
        head: null,
        changedFiles: null,
      },
    ],
    partial: true,
  });
});

test("a full escaped inline budget and a longer fingerprint fit a list page", async () => {
  const files = Array.from({ length: 64 }, (_, index) => ({
    ...file,
    path: `file-${index}`,
    patch: "\\".repeat(65536),
  }));
  replies.push(
    Response.json({ ...snapshot, total: files.length, files, fingerprint: fingerprint.repeat(2) }),
  );
  const result = await Effect.runPromise(changes(access, target, options));
  expect(result.files).toHaveLength(64);
  expect(result.fingerprint).toBe(fingerprint.repeat(2));
});

test("refresh expired cursors and vanished files, and reject unaddressable paths", async () => {
  for (const status of [400, 404]) {
    replies.push(new Response(null, { status }), new Response(null, { status }));
    expect(
      await Effect.runPromise(
        Effect.flip(changes(access, target, { ...options, page: "expired" })),
      ),
    ).toMatchObject({ status: 409 });
    expect(
      await Effect.runPromise(
        Effect.flip(filePatch(access, target, { ...options, at: fingerprint, path: file.path })),
      ),
    ).toMatchObject({ status: status === 404 ? 409 : 400 });
  }
});

test("binary sizes survive and unaddressable paths cannot trigger an endless refresh", async () => {
  const tab = "a\tb";
  replies.push(
    Response.json({
      ...snapshot,
      files: [
        { ...file, binary: true, size: 300, patch: null },
        { ...file, path: tab },
      ],
    }),
  );
  const result = await Effect.runPromise(changes(access, target, options));
  expect(result.files[0]?.size).toBe(300);
  const before = requests.length;
  expect(
    await Effect.runPromise(
      Effect.flip(
        filePatch(access, target, { ...options, path: tab, at: result.fingerprint, page: "more" }),
      ),
    ),
  ).toMatchObject({ status: 400 });
  expect(requests.length).toBe(before);
});

test("a branch summary and its next patch page use an exact checkout and fingerprint", async () => {
  replies.push(
    Response.json({ ...snapshot, privateField: "omit" }),
    Response.json({ fingerprint, file: { ...file, patch: "+line 2" } }),
  );
  const result = await Effect.runPromise(changes(access, target, options));
  expect(result).not.toHaveProperty("privateField");
  expect(result.nextPage).toBe("list+2");
  replies.unshift(Response.json({ ...snapshot, files: [{ ...file, path: "x".repeat(4097) }] }));
  const later = await Effect.runPromise(
    changes(access, target, { ...options, page: result.nextPage }),
  );
  expect(new URL(requests.at(-1)!.url).searchParams.get("page")).toBe("list+2");
  expect(later.files[0]?.patch).toBe(file.patch);
  const next = await Effect.runPromise(
    filePatch(access, target, {
      ...options,
      at: result.fingerprint,
      path: file.path,
      page: result.files[0]?.patchNextPage,
    }),
  );
  expect(next.file.patch).toBe("+line 2");
  const url = new URL(requests.at(-1)!.url);
  expect(url.pathname).toBe("/api/v1/ships/example-ship/crew/worker/diff/file");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    ...options,
    at: fingerprint,
    path: file.path,
    page: "file+1",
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

test("report Git errors and missing ready checkouts as partial", async () => {
  for (const [provisioned, metadata, partial] of [
    ["ready", null, true],
    ["ready", { error: "timed out" }, true],
    ["pending", { error: "timed out" }, true],
    ["unprovisioned", { error: "unreadable" }, true],
    ["pending", null, false],
    ["unprovisioned", null, false],
  ] as const) {
    replies.push(
      Response.json(feature),
      Response.json({
        ...detail,
        crew: { partial: false },
        crewMembers: [
          {
            id: target.member,
            name: "Worker",
            contexts: [{ provisioned, git: metadata }],
          },
        ],
      }),
    );
    expect(await Effect.runPromise(checkouts(access, target.captain))).toEqual({
      items: [],
      partial,
    });
  }
});

test("an older captain cannot serve diffs and computation failures are distinct from timeouts", async () => {
  replies.push(
    Response.json(feature),
    Response.json({
      ...detail,
      crew: null,
      crewMembers: [
        {
          id: target.member,
          name: "Worker",
          contexts: [{ git: { source: "gateway", branch: "main" } }],
        },
      ],
    }),
    new Response("private Git output", { status: 500 }),
    new Response(null, { status: 503 }),
  );
  expect(await Effect.runPromise(checkouts(access, target.captain))).toEqual({
    items: [],
    partial: true,
  });
  for (const status of [500, 503] as const) {
    const error = await Effect.runPromise(Effect.flip(changes(access, target, options)));
    expect(error.status).toBe(status);
    expect(JSON.stringify(error)).not.toContain("private Git output");
  }
});
