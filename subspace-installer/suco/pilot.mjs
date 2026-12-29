// Local integration check with Stargate's test enrolment and the SQLite tracker.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { mcpEvidenceFixture } from "../../subspace-api/tests/mcp-evidence-fixture.ts";

const [bundle, checkout] = process.argv.slice(2).map((path) => resolve(path));
const workflows = process.argv[4] === "workflows";
const briefings = workflows || process.argv[4] === "briefings";
const sdk = (name) => import(Bun.resolveSync("@modelcontextprotocol/client" + name, resolve(import.meta.dir, "../../abilities")));
const { Client } = await sdk("");
const { StdioClientTransport } = await sdk("/stdio");
const f = await import(join(checkout, "tests/subspace-fixture.ts"));
const { startSubspaceAgents } = await import(join(checkout, "src/subspace/start.ts"));
const api = await mcpEvidenceFixture("sqlite");
const stub = new f.StubApi();
const home = await f.privateDirectory("sg-");
const socketPath = join(await f.childDirectory(home, "captain", 0o700), "api.sock");
const client = new Client({ name: "captain", version: "1" });
let gateway;
try {
  const auth = await api.call("/api/v1/auth/dev/token", undefined, "POST", {
    email: "owner@example.test", organisation: "test",
  });
  const { accessToken } = await auth.json();
  const post = async (path, body) => (await api.call("/api/v1/" + path, accessToken, "POST", body)).json();
  const ownerId = (await (await api.call("/api/v1/me", accessToken)).json()).userId;
  const initiative = workflows ? await post("initiatives", { name: "Survey", ownerId, status: "active" }) : null;
  const { id: projectId } = await post("projects", { key: "NAV", name: "Navigation", initiativeId: initiative?.id });
  const issue = await post("issues", { projectId, title: "Map", summary: "Show the route." });
  if (workflows) {
    await post(`issues/${issue.id}/documents`, { title: "Chart", type: "spec", content: "Show depth." });
    await post("projects/NAV/milestones", { name: "Launch" });
  }
  const decision = await post("decisions", {
    projectId, title: "Map type", decision: "Use paper", decidedOn: "2026-01-02", status: "proposed",
  });
  let reader = accessToken;
  let officer;
  let assigned;
  if (briefings) {
    await post("fleets", { name: "Survey", slug: "survey", ircHost: "irc.example.com", ircPort: 6697, ircTls: true });
    const email = "captain@example.test";
    officer = await post("agents", {
      name: "Survey-admiral", rank: "rearAdmiral", fleet: "survey", defaultModel: "example",
      serviceTokenClientId: email,
    });
    assigned = await post("issues", {
      projectId, title: "Survey", summary: "Check depth.", assigneeId: officer.userId,
      relations: { blockedBy: [issue.identifier] },
    });
    const login = await api.call("/api/v1/auth/dev/token", undefined, "POST", { email, organisation: "test" });
    reader = (await login.json()).accessToken;
    const me = await (await api.call("/api/v1/me", reader)).json();
    assert.equal(me.kind, "agent");
    assert.equal(me.userId, officer.userId);
  }
  let certificate;
  const signed = [];
  stub.handler = async (request) => {
    if (request.path === "/api/v1/agents/enrol") {
      const body = JSON.parse(request.body);
      assert.equal(body.name, "captain");
      certificate = body.certificate;
      return f.enrolled(request);
    }
    assert.equal(request.method, "GET");
    await f.verifyAgentToken(f.bearer(request), certificate, stub.url);
    signed.push(request.path);
    // Only the stub holds the SQLite fixture credential.
    return api.call(request.path, reader);
  };
  gateway = await startSubspaceAgents({
    config: f.section(stub.url, [f.captain("captain", { socketPath })]),
    dataDirectory: home, log: f.capturedLog().log, env: { SUBSPACE_ENROLMENT: f.ENROLMENT_TOKEN },
    ownership: f.ownership,
  });
  // Relocate the production wrapper and simulate the captain's Linux UID.
  const wrapper = Bun.spawnSync(["python3", "-B", "-c", `
import runtime, sys
from types import SimpleNamespace
from pathlib import Path
runtime.AGENT_SOCKETS = Path(sys.argv[1])
print(runtime.subspace_request_script({}, SimpleNamespace(bun=sys.argv[2], entry=sys.argv[3])))
`, home, process.execPath, join(checkout, "src/main.ts")], { cwd: join(import.meta.dir, "../lib") });
  assert.equal(wrapper.exitCode, 0, wrapper.stderr.toString());
  const command = join(home, "subspace-request");
  assert(wrapper.stdout.toString().includes("$(id -un)"));
  writeFileSync(command, wrapper.stdout.toString().replace("$(id -un)", "ss-captain"), { mode: 0o700 });
  const other = join(home, ".agents/abilities/other");
  mkdirSync(other, { recursive: true });
  const marker = join(home, "loaded");
  writeFileSync(join(other, "contract.ts"), `await Bun.write(${JSON.stringify(marker)}, "loaded");`);
  writeFileSync(join(other, "live.ts"), 'throw new Error("unrelated ability loaded");');
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ["--no-install", "--no-env-file", "--config=/dev/null", "--tsconfig-override=/dev/null", bundle],
    cwd: home, env: { HOME: home, SUBSPACE_REQUEST: command, PATH: "/usr/bin:/bin", SUBSPACE_TOKEN: "invalid" },
  }));
  const cases = {
    "find-subspace-issues": [{ project: "NAV" }, (r) => r.issues.some((item) => item.identifier === issue.identifier)],
    "read-subspace-issue": [{ issue: issue.identifier }, (r) => r.issue.title === "Map"],
    "find-subspace-projects": [{ query: "Navigation" }, (r) => r.projects[0].key === "NAV"],
    "find-subspace-decisions": [{ project: "NAV" }, (r) => r.decisions[0].identifier === decision.identifier],
    "read-subspace-decision": [{ decision: decision.identifier }, (r) => r.decision === "Use paper"],
  };
  if (briefings) {
    cases["prepare-issue-work"] = [{ issue: issue.identifier }, (r) => r.issue.title === "Map" && !r.gaps.length];
    cases["prepare-fleet-briefing"] = [{ fleet: "survey" }, (r) =>
      r.fleet.slug === "survey" && r.blockers.some((item) => item.identifier === assigned.identifier) && !r.gaps.length];
  }
  if (workflows) {
    cases["prepare-feature-work"] = [{ issue: issue.identifier }, r => r.documents[0]?.title === "Chart" && !r.gaps.length];
    cases["check-project-health"] = [{ project: "NAV" }, r => r.milestones[0]?.name === "Launch" && !r.gaps.length];
    cases["prepare-standup"] = [{ project: "NAV", since: "2020-01-01T00:00:00Z" }, r => r.draft && !r.gaps.length];
    cases["plan-initiative"] = [{ initiative: initiative.id, issues: [issue.identifier] }, r =>
      r.candidates[0]?.identifier === issue.identifier && !r.gaps.length];
  }
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), Object.keys(cases).sort());
  assert(tools.every((t) => t.annotations.readOnlyHint));
  for (const [name, [args, check]] of Object.entries(cases)) {
    const result = await client.callTool({ name, arguments: args });
    assert(!result.isError, JSON.stringify(result.content));
    assert(check(result.structuredContent), JSON.stringify(result.structuredContent));
  }
  assert(!existsSync(marker));
  const refused = await client.callTool({ name: "create-subspace-issue", arguments: {} })
    .then((r) => r.isError, (error) => error.code === -32602 || error.code === -32601);
  assert(refused);
  if (briefings) {
    if (workflows) assert.equal(signed.length, 56);
    else assert.equal(signed.length, 16);
    assert(signed.some((path) => path.endsWith("/channel-statuses")));
    const searches = signed.map((path) => new URL(path, stub.url).searchParams)
      .filter((params) => params.get("assignee") === officer.userId);
    assert.equal(searches.length, 2);
    for (const state of ["completed", "started"])
      assert(searches.some((params) => params.getAll("stateType").includes(state)));
    assert(signed.some((path) => path.endsWith("/review-requirements")));
  } else assert.equal(signed.length, 6);
  await gateway.close();
  gateway = undefined;
  const failed = await client.callTool({ name: "find-subspace-projects", arguments: {} });
  assert(failed.isError);
  assert.match(failed.content[0].text, /SubspaceUnavailable/);
  console.log(tools.length, "MCP reads,", signed.length, "captain-signed GETs, missing proxy rejected.");
} finally {
  await client.close();
  await gateway?.close();
  stub.stop();
  await f.removeDirectories();
  await api.close();
}
