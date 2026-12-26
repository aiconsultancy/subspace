import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mcpEvidenceFixture } from "../../subspace-api/tests/mcp-evidence-fixture.ts";
import { collection } from "./collection.mjs";

async function installed(origin, token, check) {
  const home = mkdtempSync(join(tmpdir(), "suco-standup-"));
  try {
    const { cli, revision } = collection(home);
    const added = await cli({}, "add", revision, "prepare-standup");
    expect(added.abilities).toContain("example/check-project-health");
    expect(added.abilities).toContain("example/prepare-fleet-briefing");
    await check((name, input) =>
      cli(
        { SUBSPACE_API_URL: origin, SUBSPACE_TOKEN: token },
        "run",
        "example/" + name,
        "--input",
        JSON.stringify(input),
      ),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("installed standup uses project health and activity from Subspace", async () => {
  const api = await mcpEvidenceFixture("sqlite");
  try {
    const auth = await api.call("/api/v1/auth/dev/token", undefined, "POST", {
      email: "owner@example.test",
      organisation: "test",
    });
    const { accessToken } = await auth.json();
    const post = async (path, body) =>
      (await api.call("/api/v1/" + path, accessToken, "POST", body)).json();
    const { id: projectId } = await post("projects", { name: "Navigation", key: "NAV" });
    const { identifier } = await post("issues", {
      projectId,
      title: "Map",
      summary: "Show the route.",
    });
    await post("issues", {
      projectId,
      title: "Obtain chart",
      summary: "Use the latest edition.",
      relations: { blocks: [identifier] },
    });
    await installed(api.origin, accessToken, async (run) => {
      const draft = await run("prepare-standup", { project: "NAV", since: "2020-01-01T00:00:00Z" });
      expect(draft).toMatchObject({
        draft: true,
        gaps: [],
        blockers: [{ identifier }],
        findings: [{ kind: "blocked", keys: [identifier] }],
      });
      expect(draft.changes.map((i) => i.identifier)).toContain(identifier);
      expect(draft.sources.some((p) => p.startsWith("/api/v1/issue-cycles?"))).toBe(true);
    });
  } finally {
    await api.close();
  }
}, 30000);

test("authorised health and draft reads distinguish date bounds, missing data and empty rosters", async () => {
  const project = {
    id: "p",
    key: "NAV",
    name: "Navigation",
    status: "started",
    targetDate: null,
    leadName: null,
    health: null,
    archived: false,
  };
  const since = "2026-03-29T00:00:00Z";
  const until = "2026-03-30T00:00:00+01:00";
  const work = (identifier, time) => ({
    identifier,
    title: "Survey",
    state: { type: "started", name: "Started" },
    version: 1,
    lastActivityAt: time,
    lastActivity: { kind: "issue.updated", occurredAt: time },
    assignee: null,
    milestoneId: "late",
    cycleId: "active",
    estimate: null,
    blocked: identifier === "NAV-1",
    pullRequestSummary: null,
  });
  const a = work("NAV-1", since),
    b = work("NAV-2", "2026-03-29T23:00:00Z");
  const decision = {
    identifier: "D-1-NAV",
    title: "Decide",
    projectKey: "NAV",
    status: "accepted",
    decidedOn: "2026-03-29",
    updatedAt: since,
  };
  const page = (items, nextCursor = null) => Response.json({ items, nextCursor });
  let denyCycles = false,
    denyChannels = false,
    denyProject = false,
    more = false;
  const methods = [],
    queries = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      methods.push(req.method);
      const url = new URL(req.url);
      const query = url.searchParams;
      queries.push(url);
      const deny = () => Response.json({ detail: "Restricted" }, { status: 403 });
      switch (url.pathname) {
        case "/api/v1/projects/NAV":
          return denyProject ? deny() : Response.json(project);
        case "/api/v1/issue-cycles":
          return denyCycles
            ? deny()
            : page([
                {
                  id: "active",
                  number: 3,
                  state: "current",
                  startDate: "2026-03-21",
                  endDate: "2026-04-04",
                },
              ]);
        case "/api/v1/projects/NAV/milestones":
          return page([
            { id: "late", name: "Late", targetDate: "2026-03-30", status: "overdue" },
            { id: "today", name: "Today", targetDate: "2026-03-31", status: "next" },
            { id: "done", name: "Shipped", targetDate: "2026-03-29", status: "done" },
          ]);
        case "/api/v1/issues":
          if (query.get("hasEvidence") === "false")
            return page([
              { ...b, identifier: "NAV-3", state: { name: "Done", type: "completed" } },
            ]);
          if (query.has("cursor")) return page([a, b], more ? "next" : null);
          return page([a], "second");
        case "/api/v1/issues/NAV-2/activity":
          return page([
            b.lastActivity,
            { kind: "issue.created", occurredAt: "2026-03-29T22:59:59Z" },
          ]);
        case "/api/v1/decisions":
          return page([
            decision,
            decision,
            { ...decision, identifier: "D-2-NAV", updatedAt: until },
          ]);
        case "/api/v1/fleets/crew":
          return Response.json({
            id: "crew",
            name: "Crew",
            slug: "crew",
            agents: [
              { userId: "a", available: true },
              { userId: "b", available: false },
            ],
          });
        case "/api/v1/fleets/crew/channel-statuses":
          return page([]);
        case "/api/v1/fleets/empty":
          return Response.json({ id: "empty", name: "Empty", slug: "empty", agents: [] });
        case "/api/v1/fleets/empty/channel-statuses":
          return denyChannels ? deny() : page([]);
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    await installed(server.url.origin, "fixture", async (run) => {
      const check = () =>
        run("check-project-health", { project: "NAV", asOf: "2026-03-31T00:00:00Z", staleDays: 2 });
      const health = await check();
      expect(health).toMatchObject({
        coverage: "complete",
        active: true,
        gaps: [],
        cycles: [{ number: 3 }],
      });
      expect(health.issues.map((i) => i.identifier)).toEqual(["NAV-1", "NAV-2"]);
      expect(health.findings.map((f) => [f.kind, f.keys])).toEqual([
        ["blocked", ["NAV-1"]],
        ["missingEvidence", ["NAV-3"]],
        ["overdueMilestone", ["NAV-1", "NAV-2"]],
        ["stalled", ["NAV-1"]],
      ]);
      expect(health.sources.some((p) => p.includes("cursor=second"))).toBe(true);
      project.archived = true;
      const inactive = await check();
      expect(inactive.coverage).toBe("inactive");
      expect(inactive.findings.map((f) => f.kind)).toEqual(["blocked", "missingEvidence"]);
      project.archived = false;
      denyCycles = more = true;
      const partial = await check();
      expect(partial.coverage).toBe("partial");
      expect(partial.gaps.map((g) => g.reason)).toEqual(["more", "SubspaceRefused"]);
      const input = { project: "NAV", since, until };
      const draft = await run("prepare-standup", input);
      expect(draft.until).toBe("2026-03-29T23:00:00.000Z");
      expect(draft.gaps.some((g) => g.status === 403)).toBe(true);
      expect(draft.changes).toMatchObject([
        { identifier: "NAV-1", kind: "issue.updated" },
        { identifier: "NAV-2", kind: "issue.created", evidence: "/api/v1/issues/NAV-2/evidence" },
      ]);
      expect(draft.decisions.map((d) => d.identifier)).toEqual(["D-1-NAV"]);
      const snapshot = queries.length;
      const crew = await run("prepare-standup", { fleet: "crew", since, until });
      expect(crew.decisions.map((d) => d.identifier)).toEqual(["D-1-NAV"]);
      const scoped = queries.slice(snapshot);
      expect(
        scoped
          .filter((u) => u.pathname === "/api/v1/decisions")
          .map((u) => u.searchParams.get("issue"))
          .sort(),
      ).toEqual(["NAV-1", "NAV-2"]);
      expect(
        scoped
          .filter((u) => u.pathname === "/api/v1/issues")
          .every((u) => u.searchParams.getAll("assignee").join() === "a"),
      ).toBe(true);
      denyProject = true;
      expect((await check()).error.status).toBe(403);
      const seen = queries.length;
      const empty = { fleet: "empty", since, until };
      expect(await run("prepare-standup", empty)).toMatchObject({
        changes: [],
        blockers: [],
        gaps: [],
      });
      denyChannels = true;
      expect((await run("prepare-standup", empty)).error.status).toBe(403);
      expect(queries.slice(seen).every((u) => u.pathname.startsWith("/api/v1/fleets/"))).toBe(true);
      const before = queries.length;
      expect((await run("prepare-standup", { ...input, fleet: "empty" })).error._tag).toBe(
        "InvalidStandup",
      );
      expect((await run("prepare-standup", { ...input, until: since })).error._tag).toBe(
        "InvalidStandup",
      );
      expect(queries.length).toBe(before);
      expect(methods.every((m) => m === "GET")).toBe(true);
    });
  } finally {
    server.stop(true);
  }
}, 30000);
