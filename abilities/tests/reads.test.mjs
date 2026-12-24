import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { cpSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mcpEvidenceFixture } from "../../subspace-api/tests/mcp-evidence-fixture.ts";

const source = join(import.meta.dir, "..");
const suco = join(source, "node_modules/suco/src/main.ts");
const names = [
  "read-subspace-issue",
  "find-subspace-issues",
  "find-subspace-projects",
  "find-subspace-decisions",
  "read-subspace-decision",
];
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

test("installed collection reads the SQLite API through CLI and MCP", async () => {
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
    const { identifier } = await post("/issues", {
      projectId,
      title: "Map",
      summary: "Show the route.",
    });
    issue.issue = identifier;
    await post("/issues/" + identifier + "/comments", { body: "Ready" });
    const decision = await post("/decisions", {
      projectId,
      title: "Map type",
      decision: "Use paper",
      decidedOn: "2026-01-02",
      status: "proposed",
    });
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
    expect(tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
    const result = await client.callTool({ name: "example_read-subspace-issue", arguments: issue });
    expect(result.structuredContent).toEqual(detail);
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
