import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mcpEvidenceFixture } from "../../subspace-api/tests/mcp-evidence-fixture.ts";

const source = join(import.meta.dir, "..");
const suco = join(source, "node_modules/suco/src/main.ts");
const reads = [
  "prepare-fleet-briefing",
  "check-review-clearance",
  "prepare-issue-work",
  "read-subspace-issue",
  "find-subspace-issues",
  "find-subspace-projects",
  "find-subspace-decisions",
  "read-subspace-decision",
];
const writes = [
  "comment-on-subspace-issue",
  "create-subspace-issue",
  "ensure-subspace-issue",
  "post-subspace-project-update",
  "propose-subspace-decision",
  "update-subspace-issue",
];
const names = [...reads, ...writes];
// Exercise an owner-qualified, pinned install outside either checkout.
function collection(home) {
  const repo = join(home, "hub/example/collection.git");
  for (const folder of [...names, "_subspace"])
    cpSync(join(source, folder), join(repo, "abilities", folder), { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, SUCO_DATA: "memory" };
  const git = (...args) => {
    const p = Bun.spawnSync(["git", ...args], { cwd: repo, env });
    if (p.exitCode) throw new Error(p.stderr.toString());
    return p.stdout.toString().trim();
  };
  git("init", "-q");
  git("add", "abilities");
  git("-c", "user.name=Example", "-c", "user.email=user@example.test", "commit", "-qm", "fixture");
  writeFileSync(
    join(home, ".gitconfig"),
    '[url "' + home + '/hub/"]\n  insteadOf = https://github.com/\n',
  );
  const revision = "example/collection#" + git("rev-parse", "HEAD");
  async function cli(settings, ...args) {
    const p = Bun.spawn([process.execPath, "--no-install", "--no-env-file", suco, ...args], {
      cwd: home,
      env: { ...env, ...settings },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
      p.exited,
    ]);
    if (code !== 0 && !stderr.trim().startsWith("{")) throw new Error(stderr);
    return JSON.parse(code === 0 ? stdout : stderr);
  }
  return { env, cli, revision };
}

test("installed collection exercises the SQLite API through CLI and MCP", async () => {
  const api = await mcpEvidenceFixture("sqlite");
  const home = mkdtempSync(join(tmpdir(), "suco-reads-"));
  const client = new Client({ name: "fixture", version: "1" });
  try {
    const { env, cli, revision } = collection(home);
    expect((await cli({}, "add", revision, "read-subspace-issue")).abilities).toEqual([
      "example/read-subspace-issue",
    ]);
    const run = (settings, name, input = {}) =>
      cli(settings, "run", "example/" + name, "--input", JSON.stringify(input));
    const issue = { issue: "NAV-1" };
    expect((await run({}, "read-subspace-issue", issue)).error._tag).toBe("SubspaceNotConnected");
    expect(
      (await run({ SUBSPACE_TOKEN: "fixture-only" }, "read-subspace-issue", issue)).error._tag,
    ).toBe("SubspaceNotConnected");
    const auth = await api.call("/api/v1/auth/dev/token", undefined, "POST", {
      email: "owner@example.test",
      organisation: "test",
    });
    const { accessToken } = await auth.json();
    // A local API must remain reachable even with a broken global proxy.
    const settings = {
      HTTP_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "",
      SUBSPACE_API_URL: api.origin,
      SUBSPACE_TOKEN: accessToken,
    };
    async function post(path, body) {
      const response = await api.call("/api/v1" + path, accessToken, "POST", body);
      const result = await response.json();
      if (!response.ok) throw new Error(JSON.stringify(result));
      return result;
    }
    const { id: projectId } = await post("/projects", { name: "Navigation", key: "NAV" });
    const { identifier, id: issueId } = await post("/issues", {
      projectId,
      title: "Map",
      summary: "Show the route.",
    });
    issue.issue = identifier;
    await post("/issues", {
      projectId,
      title: "Obtain chart",
      summary: "Use the latest edition.",
      relations: { blocks: [identifier] },
    });
    const root = await post("/issues/" + identifier + "/comments", { body: "Ready" });
    await post("/issues/" + identifier + "/comments", {
      body: "Hold for approval",
      parentCommentId: root.id,
    });
    const decision = await post("/decisions", {
      projectId,
      title: "Map type",
      issueIds: [issueId],
      decision: "Use paper",
      decidedOn: "2026-01-02",
      status: "proposed",
    });
    const selected = await cli({}, "add", revision, "prepare-issue-work");
    expect(selected.abilities).toContain("example/read-subspace-decision");
    const briefing = await run(settings, "prepare-issue-work", issue);
    expect(briefing).toMatchObject({
      issue: { identifier, blocked: true },
      discussion: { items: [{ body: "Ready", replyCount: 1 }] },
      replies: [{ root: root.id, page: { items: [{ body: "Hold for approval" }] } }],
      relations: { items: [{ kind: "blockedBy", title: "Obtain chart" }] },
      decisions: {
        items: [
          {
            kind: "detail",
            value: { identifier: decision.identifier, status: "proposed", decision: "Use paper" },
          },
        ],
      },
      projectRules: { key: "NAV" },
      reviewRules: { kinds: { general: [] } },
      gaps: [],
    });
    expect(briefing.sources).toContain("/api/v1/decisions/" + decision.identifier);
    const detail = await run(settings, "read-subspace-issue", issue);
    expect(detail).toMatchObject({ issue: { identifier }, comments: [{ body: "Ready" }] });
    expect((await cli({}, "add", revision)).abilities.sort()).toEqual(
      names.map((n) => "example/" + n).sort(),
    );
    expect(
      (await run(settings, "find-subspace-issues", { project: "NAV", openOnly: true })).issues.map(
        (i) => i.identifier,
      ),
    ).toContain(identifier);
    expect(
      (await run(settings, "find-subspace-projects", { query: "Navigation" })).projects[0].key,
    ).toBe("NAV");
    expect(
      (await run(settings, "find-subspace-decisions", { project: "NAV" })).decisions[0].identifier,
    ).toBe(decision.identifier);
    expect(
      (await run(settings, "read-subspace-decision", { decision: decision.identifier })).decision,
    ).toBe("Use paper");
    expect(
      await run({ ...settings, SUBSPACE_TOKEN: "invalid" }, "find-subspace-projects"),
    ).toMatchObject({
      error: { _tag: "SubspaceRefused", status: 401 },
    });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: ["--no-env-file", suco, "mcp"],
        cwd: home,
        env: { ...env, ...settings },
      }),
    );
    const tools = (await client.listTools()).tools.filter((t) => t.name.startsWith("example_"));
    expect(tools.map((t) => t.name).sort()).toEqual(names.map((n) => "example_" + n).sort());
    expect(
      tools.every(
        (t) => !!t.annotations.readOnlyHint === reads.includes(t.name.slice("example_".length)),
      ),
    ).toBe(true);
    const result = await client.callTool({ name: "example_read-subspace-issue", arguments: issue });
    expect(result.structuredContent).toEqual(detail);
    const call = async (name, args) =>
      (await client.callTool({ name: "example_" + name, arguments: args })).structuredContent;
    const manual = await call("read-subspace-issue", issue);
    const linked = await call("find-subspace-decisions", issue);
    const choice = await call("read-subspace-decision", {
      decision: linked.decisions[0].identifier,
    });
    const prepared = await call("prepare-issue-work", issue);
    expect(prepared).toEqual(briefing);
    expect(prepared.discussion.items[0].body).toBe(manual.comments[0].body);
    expect(prepared.decisions.items[0].value).toEqual(choice);
    await checkWrites(run, settings, client);
    const fleet = "survey";
    await post("/fleets", {
      name: "Survey",
      slug: fleet,
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    const { userId } = await post("/agents", {
      name: "Survey-admiral",
      rank: "rearAdmiral",
      fleet,
      defaultModel: "example-model",
      serviceTokenClientId: "admiral@example.test",
    });
    const assigned = await post("/issues", {
      projectId,
      assigneeId: userId,
      title: "Survey the coast",
      summary: "Record depth.",
      relations: { blockedBy: [identifier] },
    });
    expect(await run(settings, "prepare-fleet-briefing", { fleet })).toMatchObject({
      error: { _tag: "SubspaceRefused", status: 404 },
    });
    const officer = await api.call("/api/v1/auth/dev/token", undefined, "POST", {
      email: "admiral@example.test",
      organisation: "test",
    });
    const report = await run(
      { ...settings, SUBSPACE_TOKEN: (await officer.json()).accessToken },
      "prepare-fleet-briefing",
      { fleet },
    );
    expect(report).toMatchObject({
      fleet: { slug: fleet },
      blockers: [{ identifier: assigned.identifier }],
      gaps: [],
    });
  } finally {
    await client.close();
    await api.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

test("the installed pairing helper signs each page request separately", async () => {
  const home = mkdtempSync(join(tmpdir(), "suco-pairing-"));
  const tokens = new Set();
  const cursors = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization");
      if (!auth?.startsWith("Bearer ") || tokens.has(auth))
        return new Response(null, { status: 401 });
      tokens.add(auth);
      if (url.pathname === "/api/v1/issues/NAV-1/comments") {
        const cursor = url.searchParams.get("cursor");
        cursors.push(cursor);
        return Response.json({ items: [], nextCursor: cursor ? null : "more + data" });
      }
      if (url.pathname === "/api/v1/issues/NAV-1")
        return Response.json({
          identifier: "NAV-1",
          projectKey: "NAV",
          type: "issue",
          title: "Map",
          summary: null,
          state: { name: "Todo", type: "unstarted" },
          assignee: null,
          priority: 0,
          blocked: false,
          version: 1,
          description: null,
          parent: null,
          children: null,
        });
      if (url.pathname === "/api/v1/issues/NAV-1/relations")
        return Response.json({
          items: [],
          nextCursor: url.searchParams.get("cursor") === "related +" ? null : "related +",
        });
      if (url.pathname === "/api/v1/decisions" && url.searchParams.get("limit") === "5")
        return Response.json({
          items: [
            {
              identifier: "D-00001-NAV",
              projectKey: "NAV",
              title: "Map",
              status: "accepted",
              decidedOn: "2026-01-02",
            },
          ],
          nextCursor: null,
        });
      if (url.pathname === "/api/v1/decisions")
        return Response.json({ detail: "Access denied" }, { status: 403 });
      return new Response(null, { status: 503 });
    },
  });
  try {
    const { cli, revision } = collection(home);
    await cli({}, "add", revision);
    const bin = join(home, "bin");
    mkdirSync(bin);
    for (const name of ["subspace_token.mjs", "subspace_workos.mjs"])
      cpSync(join(source, "../agent-skills/bin", name), join(bin, name));
    const missing = await cli(
      { SUBSPACE_HOME: home },
      "run",
      "example/find-subspace-projects",
      "--input",
      "{}",
    );
    expect(missing.error.reason).toContain("Run the installer");
    const key = join(home, "key.pem"),
      cert = join(home, "cert.pem");
    const created = [
      "openssl",
      "/opt/homebrew/opt/openssl@3/bin/openssl",
      "/usr/local/opt/openssl@3/bin/openssl",
    ].some(
      (exe) =>
        Bun.which(exe) &&
        Bun.spawnSync([
          exe,
          "req",
          "-x509",
          "-newkey",
          "ed25519",
          "-nodes",
          "-keyout",
          key,
          "-out",
          cert,
          "-subj",
          "/CN=Example",
        ]).exitCode === 0,
    );
    if (!created) throw new Error("OpenSSL with Ed25519 is required for pairing tests");
    const origin = server.url.origin;
    const device = JSON.stringify({
      key_pem: readFileSync(key, "utf8"),
      certificate: readFileSync(cert, "utf8"),
    });
    writeFileSync(
      join(home, "paired-device.json"),
      JSON.stringify({ [origin + ":device"]: device }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(home, "agent.json"),
      JSON.stringify({ api_url: origin, identity_provider: "pairing", paired_profile: home }),
      { mode: 0o600 },
    );
    const run = (name, args) =>
      cli({ SUBSPACE_HOME: home }, "run", "example/" + name, "--input", JSON.stringify(args));
    const first = await run("read-subspace-issue", { issue: "NAV-1" });
    expect(first.nextComments).toBe("more + data");
    expect(
      (await run("read-subspace-issue", { issue: "NAV-1", commentsAfter: first.nextComments }))
        .nextComments,
    ).toBeNull();
    expect(cursors).toEqual([null, "more + data"]);
    expect(tokens.size).toBe(4);
    const brief = await run("prepare-issue-work", { issue: "NAV-1" });
    expect(brief.gaps).toContainEqual({
      path: "/api/v1/issues/NAV-1/comments?cursor=more+%2B+data",
      reason: "more",
    });
    expect(brief.gaps).toContainEqual({
      path: "/api/v1/issues/NAV-1/relations?cursor=related+%2B",
      reason: "more",
    });
    expect(brief.gaps).toContainEqual({
      path: "/api/v1/decisions/D-00001-NAV",
      reason: "SubspaceUnavailable",
    });
    expect(brief.decisions.items[0]).toMatchObject({
      kind: "summary",
      value: { identifier: "D-00001-NAV" },
    });
    expect(brief.sources).toContain("/api/v1/decisions?issue=NAV-1&limit=5");
    expect(brief.sources).not.toContain("/api/v1/decisions/D-00001-NAV");
    expect((await run("find-subspace-decisions", {})).error).toMatchObject({
      _tag: "SubspaceRefused",
      status: 403,
    });
    const refused = await cli(
      { SUBSPACE_TOKEN: "fixture-only", SUBSPACE_API_URL: "http://example.test" },
      "run",
      "example/find-subspace-projects",
      "--input",
      "{}",
    );
    expect(refused.error._tag).toBe("SubspaceNotConnected");
    expect((await run("find-subspace-projects", {})).error._tag).toBe("SubspaceUnavailable");
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

async function checkWrites(run, settings, client) {
  const input = { project: "NAV", title: "Chart", summary: "Draw a chart.", agent: "Example 1" };
  const call = (name, args) => run(settings, name, args);
  expect(await call("create-subspace-issue", { ...input, agent: undefined })).toMatchObject({
    error: { _tag: "SubspaceAgentRequired" },
  });
  const tracker = await call("create-subspace-issue", {
    ...input,
    title: "Routes",
    summary: "Plan routes.",
    type: "tracker",
  });
  const created = await call("create-subspace-issue", { ...input, parent: tracker.identifier });
  expect(created).toMatchObject({ title: "Chart", projectKey: "NAV" });
  const target = { issue: created.identifier };
  const by = "**On behalf of ";
  const marker = " (Example 1):**\n\n";
  const original = await call("read-subspace-issue", target);
  expect(original.parent).toBe(tracker.identifier);
  expect(original.description.startsWith(by)).toBe(true);
  expect(original.description.endsWith(marker + input.summary)).toBe(true);
  expect(await call("ensure-subspace-issue", { ...input, title: "CHART" })).toMatchObject({
    created: false,
    issue: { identifier: created.identifier },
  });
  const greek = await call("create-subspace-issue", { ...input, title: "ος" });
  expect(await call("ensure-subspace-issue", { ...input, title: "ΟΣ" })).toMatchObject({
    created: false,
    issue: { identifier: greek.identifier },
  });
  const change = {
    ...target,
    version: created.version,
    priority: 2,
    assignee: "me",
    state: created.state.name,
  };
  expect(await call("update-subspace-issue", change)).toMatchObject({
    priority: 2,
    version: created.version + 1,
    title: input.title,
  });
  expect(await call("update-subspace-issue", change)).toMatchObject({
    error: { _tag: "SubspaceRefused", status: 409 },
  });
  expect(await call("update-subspace-issue", { ...change, assignee: "nobody" })).toMatchObject({
    error: { _tag: "SubspaceUserNotFound" },
  });
  expect(await call("update-subspace-issue", { ...change, state: "missing" })).toMatchObject({
    error: { _tag: "SubspaceStateNotFound" },
  });
  expect(
    await call("comment-on-subspace-issue", { ...target, body: "Done", agent: input.agent }),
  ).toHaveProperty("id");
  expect(
    (await call("read-subspace-issue", target)).comments[0].body.endsWith(marker + "Done"),
  ).toBe(true);
  expect(
    await call("post-subspace-project-update", {
      project: "NAV",
      body: "On course",
      agent: input.agent,
      health: "onTrack",
    }),
  ).toHaveProperty("id");
  expect((await call("find-subspace-projects", { query: "Navigation" })).projects[0].health).toBe(
    "onTrack",
  );
  const proposal = await call("propose-subspace-decision", {
    project: "NAV",
    title: "Which route?",
    decision: "Go north",
    agent: input.agent,
    issues: [created.identifier],
    choices: {
      options: [
        { id: "north", label: "North" },
        { id: "south", label: "South" },
      ],
      recommended: "north",
    },
  });
  expect(proposal).toMatchObject({ status: "proposed" });
  expect(
    (await call("read-subspace-decision", { decision: proposal.identifier })).decision.endsWith(
      marker + "Go north",
    ),
  ).toBe(true);
  const ensured = await client.callTool({
    name: "example_ensure-subspace-issue",
    arguments: { ...input, type: "tracker" },
  });
  expect(ensured.structuredContent).toMatchObject({ created: true, issue: { type: "tracker" } });
  const trackers = await call("find-subspace-issues", {
    project: "NAV",
    query: input.title,
    type: "tracker",
    includeArchived: true,
  });
  expect(trackers.issues.map((i) => i.type)).toEqual(["tracker"]);
  const current = await call("read-subspace-issue", target);
  await call("update-subspace-issue", {
    ...target,
    version: current.issue.version,
    parent: trackers.issues[0].identifier,
  });
  expect((await call("read-subspace-issue", target)).parent).toBe(trackers.issues[0].identifier);
}

test("selective ensure pages through matches and retries only idempotent creates", async () => {
  const home = mkdtempSync(join(tmpdir(), "suco-retry-"));
  const attempts = [],
    searches = [];
  const issue = {
    identifier: "NAV-12",
    projectKey: "NAV",
    title: "Map",
    summary: "Show the route.",
    type: "issue",
    state: { name: "Todo", type: "unstarted" },
    assignee: null,
    priority: 0,
    blocked: false,
    version: 1,
  };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      switch (url.pathname) {
        case "/api/v1/me":
          return Response.json({ userId: "agent", displayName: "Captain", kind: "agent" });
        case "/api/v1/projects/NAV":
          return Response.json({ id: "project" });
        case "/api/v1/issues": {
          const cursor = url.searchParams.get("cursor");
          searches.push(cursor);
          return Response.json({
            items: cursor ? [] : [{ ...issue, title: "Other map" }],
            nextCursor: cursor ? null : "page two",
          });
        }
        case "/api/v1/issues/idempotent": {
          const body = await req.json();
          attempts.push(body);
          if (body.title === "Denied") return Response.json({ detail: "Denied" }, { status: 403 });
          if (attempts.length === 1) return new Response(null, { status: 503 });
          return Response.json(issue);
        }
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const { cli, revision } = collection(home);
    const added = await cli({}, "add", revision, "ensure-subspace-issue");
    expect(added.abilities.sort()).toEqual([
      "example/create-subspace-issue",
      "example/ensure-subspace-issue",
      "example/find-subspace-issues",
    ]);
    const run = (title) =>
      cli(
        { SUBSPACE_TOKEN: "fixture-only", SUBSPACE_API_URL: server.url.origin },
        "run",
        "example/ensure-subspace-issue",
        "--input",
        JSON.stringify({ title, project: "NAV", summary: issue.summary, agent: "Example 1" }),
      );
    expect(await run("Map")).toMatchObject({ created: true, issue });
    expect(searches).toEqual([null, "page two"]);
    expect(attempts).toHaveLength(2);
    expect(attempts[0].idempotencyKey).toBeString();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0].description).toBe(issue.summary);
    expect(await run("Denied")).toMatchObject({ error: { _tag: "SubspaceRefused", status: 403 } });
    expect(attempts).toHaveLength(3);

    // A user ability imports installed contracts through the owner namespace.
    const caller = join(home, ".agents/abilities/report-map");
    mkdirSync(caller);
    for (const file of ["contract.ts", "live.ts"]) {
      const code = readFileSync(join(source, "ensure-subspace-issue", file), "utf8")
        .replaceAll('"../', '"../example/')
        .replace('"ensure-subspace-issue"', '"report-map"');
      writeFileSync(join(caller, file), code);
    }
    const report = await cli(
      { SUBSPACE_TOKEN: "fixture-only", SUBSPACE_API_URL: server.url.origin },
      "run",
      "report-map",
      "--input",
      JSON.stringify({ title: "Map", project: "NAV", summary: issue.summary }),
    );
    expect(report).toMatchObject({ created: true, issue });
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);

test("installed review check uses only pinned GitHub reads and rejects movement", async () => {
  const home = mkdtempSync(join(tmpdir(), "suco-reviews-"));
  try {
    const { cli, revision } = collection(home);
    await cli({}, "add", revision, "check-review-clearance");
    // Match only the expected GETs. No real CLI, network, tokens or local checkout.
    writeFileSync(
      join(home, "gh"),
      `#!/bin/sh
set -eu
echo "$*" >>"$HOME/calls"
test "$1 $2 $3 $4 $5" = "api --hostname github.com --method GET"
case "$6" in
  repos/example/navigation/pulls/42)
    head=${"a".repeat(40)}
    if test -f "$HOME/read-$MODE" && test "$MODE" = move; then head=${"d".repeat(40)}; fi
    touch "$HOME/read-$MODE"
    echo '{"state":"open","head":{"sha":"'"$head"'"},"base":{"ref":"release/test","sha":"${"e".repeat(40)}"}}';;
  repos/example/navigation/git/ref/heads/release/test)
    echo '{"object":{"sha":"${"b".repeat(40)}"}}';;
  repos/example/navigation/compare/${"b".repeat(40)}...${"a".repeat(40)}?per_page=1)
    echo '{"merge_base_commit":{"sha":"${"c".repeat(40)}"}}';;
  repos/example/navigation/contents/AGENTS.md?ref=${"b".repeat(40)})
    if test "$MODE" = unavailable; then exit 1; fi
    if test "$MODE" = known; then
      echo '{"type":"file","encoding":"base64","content":"${readFileSync(join(source, "../AGENTS.md")).toString("base64")}"}'
      exit 0
    fi
    echo '{"type":"file","encoding":"base64","content":"bmV3IHBvbGljeQ=="}';;
  *) exit 2;;
esac
`,
      { mode: 0o700 },
    );
    const run = (mode, evidence = {}) =>
      cli(
        { PATH: home + ":/bin:/usr/bin", MODE: mode },
        "run",
        "example/check-review-clearance",
        "--input",
        JSON.stringify({ repository: "example/navigation", pullRequest: 42, ...evidence }),
      );
    const report = await run("normal");
    expect(report).toMatchObject({
      status: "unknown",
      revision: {
        head: "a".repeat(40),
        target: "release/test",
        targetCommit: "b".repeat(40),
        mergeBase: "c".repeat(40),
      },
    });
    expect(
      (
        await run("known", {
          complete: true,
          receipts: [
            {
              requirement: "thermo",
              session: "fixture",
              source: "https://github.com/example/navigation/pull/42",
              independent: true,
              verdict: "clear",
              openFindings: [],
              decisionsRecorded: true,
              head: report.revision.head,
              target: report.revision.target,
              mergeBase: report.revision.mergeBase,
            },
          ],
        })
      ).status,
    ).toBe("covered");
    expect(report.reason).toContain("Unrecognised");
    expect((await run("move")).reason).toContain("moved");
    expect((await run("unavailable")).status).toBe("unknown");
    const calls = readFileSync(join(home, "calls"), "utf8").trim().split("\n");
    expect(
      calls.every((call) =>
        call.startsWith("api --hostname github.com --method GET repos/example/navigation/"),
      ),
    ).toBe(true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);

test("selective fleet briefing keeps scoped, partial and empty reads distinct", async () => {
  const home = mkdtempSync(join(tmpdir(), "suco-fleet-"));
  const requests = [];
  const timestamp = "2026-03-01T10:00:00Z";
  const action = {
    id: "decision",
    shipId: "ship",
    kind: "decision",
    reference: "D-1-NAV",
    title: "Choose route",
    urgent: true,
    createdAt: timestamp,
  };
  const channel = {
    shipId: "ship",
    freshness: "stale",
    confirmed: false,
    current: {
      headline: "Charting",
      phase: "started",
      nextStep: "Check depth",
      updatedAt: timestamp,
    },
    issueReferences: ["NAV-1"],
    actions: [action, { ...action, id: "other", kind: "review" }],
  };
  const issue = {
    identifier: "NAV-1",
    title: "Map",
    assignee: { displayName: "Pilot" },
    state: { name: "Started", type: "started" },
    blocked: true,
    lastActivityAt: timestamp,
    pullRequestSummary: null,
  };
  let mode = "empty";
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push([req.method, url]);
      switch (url.pathname) {
        case "/api/v1/fleets/survey":
          return Response.json({
            id: "fleet",
            slug: "survey",
            name: "Survey",
            vmHost: "hidden",
            agents:
              mode === "empty"
                ? []
                : [
                    { userId: "former", available: false },
                    ...(mode === "inactive"
                      ? []
                      : [
                          { userId: "one", available: true },
                          { userId: "two", available: true },
                        ]),
                  ],
          });
        case "/api/v1/fleets/fleet/channel-statuses":
          if (mode === "restricted") return Response.json({}, { status: 403 });
          return Response.json({
            items: mode === "empty" ? [] : [channel, { ...channel, shipId: null }],
          });
        case "/api/v1/issues":
          if (url.searchParams.has("completedSince")) {
            if (mode === "partial") return Response.json({}, { status: 403 });
            return Response.json({
              items: [
                {
                  ...issue,
                  identifier: "NAV-2",
                  state: { name: "Done", type: "completed" },
                  blocked: false,
                  pullRequestSummary: { open: 0, merged: 1, lastObservedAt: timestamp },
                },
              ],
              nextCursor: null,
            });
          }
          return Response.json({ items: [issue], nextCursor: mode === "partial" ? "a + b" : null });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    const { cli, revision } = collection(home);
    await cli({}, "add", revision, "prepare-fleet-briefing");
    const run = () =>
      cli(
        { SUBSPACE_TOKEN: "fixture-only", SUBSPACE_API_URL: server.url.origin },
        "run",
        "example/prepare-fleet-briefing",
        "--input",
        JSON.stringify({ fleet: "survey" }),
      );
    expect(await run()).toMatchObject({
      channels: [],
      activeWork: [],
      pendingDecisions: [],
      blockers: [],
      deliveries: [],
      gaps: [],
    });
    expect(requests).toHaveLength(2);
    mode = "inactive";
    expect((await run()).sources).toHaveLength(2);
    expect(requests).toHaveLength(4);
    mode = "restricted";
    expect(await run()).toMatchObject({ error: { _tag: "SubspaceRefused", status: 403 } });
    expect(requests).toHaveLength(6);
    mode = "partial";
    const partial = await run();
    expect(partial.channels[0].freshness).toBe("stale");
    expect(partial.pendingDecisions).toEqual([action]);
    expect(partial.activeWork).toEqual([issue]);
    expect(partial.blockers).toEqual([issue]);
    expect(partial.gaps[0].path).toContain("cursor=a+%2B+b");
    expect(partial.gaps[1]).toMatchObject({ reason: "SubspaceRefused", status: 403 });
    expect(partial.sources).toHaveLength(3);
    mode = "full";
    const full = await run();
    expect(full.deliveries).toMatchObject([
      { identifier: "NAV-2", pullRequestSummary: { merged: 1 } },
    ]);
    expect(full.gaps).toEqual([]);
    expect(full.fleet).not.toHaveProperty("vmHost");
    expect(Date.parse(full.observedAt) - Date.parse(full.deliveriesSince)).toBe(86400000);
    expect([...full.sources].sort()).toEqual(
      requests
        .slice(-4)
        .map(([, url]) => url.pathname + url.search)
        .sort(),
    );
    for (const [method, url] of requests) {
      expect(method).toBe("GET");
      if (url.pathname === "/api/v1/issues")
        expect(url.searchParams.getAll("assignee")).toEqual(["one", "two"]);
    }
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 30000);
