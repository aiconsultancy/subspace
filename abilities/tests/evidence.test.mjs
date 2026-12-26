import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mcpEvidenceFixture } from "../../subspace-api/tests/mcp-evidence-fixture.ts";
import { collection, source } from "./collection.mjs";

test("installed evidence previews, refuses stale approval and updates one PR entry", async () => {
  const api = await mcpEvidenceFixture("sqlite");
  const home = mkdtempSync(join(tmpdir(), "suco-evidence-test-"));
  let denied = false;
  let denySave = false;
  let loseReply = false;
  const writes = [];
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      if (pathname.includes("/evidence") && req.method !== "GET") {
        writes.push(req.method);
        if (denied || (denySave && pathname.endsWith("/evidence/for-pr")))
          return Response.json({ detail: "Denied" }, { status: 403 });
      }
      const reply = await fetch(api.origin + pathname + search, {
        method: req.method,
        headers: req.headers,
        body: req.body ? await req.arrayBuffer() : undefined,
      });
      if (loseReply && pathname.endsWith("/evidence/for-pr") && req.method === "POST") {
        await reply.arrayBuffer();
        return new Response(null, { status: 504 });
      }
      return reply;
    },
  });
  try {
    const identity = { email: "owner@example.test", organisation: "test" };
    const { accessToken } = await (
      await api.call("/api/v1/auth/dev/token", undefined, "POST", identity)
    ).json();
    const create = async (path, body) =>
      (await api.call("/api/v1/" + path, accessToken, "POST", body)).json();
    const project = await create("projects", { key: "NAV", name: "Navigation" });
    const { identifier } = await create("issues", {
      projectId: project.id,
      title: "Map",
      summary: "Show the route.",
    });
    const list = async () =>
      (await (await api.call("/api/v1/issues/" + identifier + "/evidence", accessToken)).json())
        .items;
    const { cli, revision } = collection(home);
    await cli({}, "add", revision, "collect-delivery-evidence");
    const settings = {
      PATH: home + ":" + process.env.PATH,
      SUBSPACE_EVIDENCE_BIN: join(source, "../agent-skills/bin"),
      SUBSPACE_API_URL: proxy.url.origin,
      SUBSPACE_TOKEN: accessToken,
    };
    const run = (request) =>
      cli(
        settings,
        "run",
        "example/collect-delivery-evidence",
        "--input",
        JSON.stringify({ request }),
      );
    const prepare = await run({ mode: "prepare", clients: ["web"] });
    expect(prepare.message).toContain("dev:mock");
    const pullRequest = "https://github.com/example/navigation/pull/42";
    const card = "docs/changes/map/evidence/review.png";
    const head = "a".repeat(40);
    const setHead = (sha, visual = false) =>
      writeFileSync(
        join(home, "pr"),
        JSON.stringify({
          html_url: pullRequest,
          title: identifier + " Map",
          body_html: visual
            ? '<img src="https://github.com/example/navigation/blob/' +
              sha +
              "/" +
              card +
              '?raw=true">'
            : "",
          body: visual
            ? "![Map][map]\n\n[map]: https://github.com/example/navigation/blob/" +
              sha +
              "/" +
              card +
              "?raw=true"
            : "```\n![Map](https://github.com/example/navigation/blob/" +
              sha +
              "/" +
              card +
              "?raw=true)\n```",
          head: { sha },
        }),
      );
    setHead(head);
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
set -eu
test "$1 $2 $3 $4 $5" = "api --hostname github.com --method GET"
case "$8" in
 repos/example/navigation/pulls/42) cat "$HOME/pr";;
 repos/example/navigation/contents/${card}?ref=${"b".repeat(40)}) cat "$HOME/card";;
 *) exit 1;;
esac
`,
      { mode: 0o700 },
    );
    writeFileSync(
      join(home, "card"),
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const draft = {
      mode: "preview",
      issue: identifier,
      pullRequest,
      head,
      title: "Map",
      checks: "Checks passed.",
      agent: "Example 1",
      cards: [],
    };
    const publish = (input, preview) =>
      run({ ...input, mode: "publish", approvedPreview: preview.digest, fixturesVerified: true });
    expect((await run({ ...draft, issue: identifier + "1" })).error.reason).toContain("reference");
    const preview = await run(draft);
    expect(preview).toMatchObject({ status: "preview", preview: { head, previous: null } });
    expect(preview.preview.note).toContain("(Example 1)");
    expect((await publish({ ...draft, checks: "Different" }, preview)).error.reason).toContain(
      "changed",
    );
    expect(writes).toEqual([]);
    denied = true;
    expect((await publish(draft, preview)).error.reason).toContain("403");
    expect(await list()).toHaveLength(0);
    denied = false;
    loseReply = true;
    expect((await publish(draft, preview)).error.reason).toContain("before previewing again");
    loseReply = false;
    const [first] = await list();
    expect(first.commitSha).toBe(head);
    expect((await publish(draft, preview)).error.reason).toContain("changed");
    expect((await publish(draft, await run(draft))).message).toContain("unchanged");
    expect(writes).toEqual(["POST", "POST", "POST"]);
    const updated = { ...draft, head: "b".repeat(40), cards: [card] };
    setHead(updated.head);
    expect((await run(draft)).error.reason).toContain("head");
    expect((await run(updated)).error.reason).toContain("Embed");
    setHead(updated.head, true);
    expect((await run({ ...updated, cards: [] })).error.reason).toContain("Embed");
    const next = await run(updated);
    expect(next).toMatchObject({
      status: "preview",
      preview: { cards: [{ width: 1, height: 1 }], previous: { id: first.id } },
    });
    denySave = true;
    expect((await publish(updated, next)).error).toMatchObject({ refused: false });
    expect(await list()).toMatchObject([
      { id: first.id, commitSha: head, media: [{ fileName: "review.png" }] },
    ]);
    denySave = false;
    expect(await publish(updated, await run(updated))).toMatchObject({ status: "published" });
    expect(await list()).toMatchObject([
      { id: first.id, commitSha: updated.head, media: [{ fileName: "review.png" }] },
    ]);
    const [current] = await list();
    await create("issues/" + identifier + "/evidence/" + current.id + "/remove", {
      version: current.version,
    });
    setHead(head);
    expect((await publish(draft, await run(draft))).error.reason).toContain("410");
    expect(await list()).toEqual([]);
  } finally {
    proxy.stop(true);
    await api.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
