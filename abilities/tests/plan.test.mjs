import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { collection } from "./collection.mjs";
import { phasesFor } from "../plan-initiative/live.ts";
import { PlanCycle } from "../plan-initiative/contract.ts";
import { fixture, issue, page } from "./packet-fixture.mjs";

test("the dependency graph deduplicates selected nodes and rejects cycles", () => {
  const a = { identifier: "NAV-1", dependsOn: ["NAV-2"] },
    b = { identifier: "NAV-2", dependsOn: [] };
  expect(phasesFor([a, a, b]).map((p) => p.issues)).toEqual([["NAV-2"], ["NAV-1"]]);
  expect(phasesFor([a, { ...b, dependsOn: ["NAV-1"] }])).toBeInstanceOf(PlanCycle);
});
test("installed initiative plan scopes work and reuses duplicate selections", async () => {
  const home = mkdtempSync(join(tmpdir(), "plan-test-"));
  const initiative = crypto.randomUUID();
  let archived = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { pathname, searchParams } = new URL(req.url);
      const path = pathname.slice(7);
      if (path === "/initiatives/" + initiative)
        return Response.json({
          id: initiative,
          version: 2,
          name: "Trial",
          status: "active",
          archived,
          ancestorArchived: false,
          targetDate: null,
          fleetId: null,
        });
      if (path === "/initiatives/" + initiative + "/projects")
        return searchParams.has("cursor") ? page([{ key: "NAV" }]) : page([], "next");
      if (path === "/projects/NAV")
        return Response.json({
          ...(await fixture("ok", path).json()),
          id: "p",
          name: "Navigation",
          status: "started",
          archived: false,
          health: null,
          targetDate: null,
          leadName: "Lead",
        });
      if (path === "/issues") return page();
      if (path === "/issues/NAV-1/relations")
        return page([{ ...issue, identifier: "NAV-9", kind: "blockedBy" }]);
      if (path === "/issue-cycles" || path.endsWith("/milestones") || path === "/decisions")
        return page();
      return fixture("ok", path);
    },
  });
  try {
    const { cli, revision } = collection(home);
    await cli({}, "add", revision);
    const run = (name, input) =>
      cli(
        {
          PATH: home + ":/bin:/usr/bin",
          SUBSPACE_TOKEN: "fixture",
          SUBSPACE_API_URL: server.url.origin,
        },
        "run",
        "example/" + name,
        "--input",
        JSON.stringify(input),
      );
    const plan = await run("plan-initiative", { initiative, issues: ["NAV-1", "NAV-1"] });
    expect(plan).toMatchObject({
      gaps: [],
      phases: [{ phase: 1, issues: ["NAV-1"] }],
      candidates: [{ suggestedOwner: "Lead", acceptanceCriteria: ["Floats for 10 minutes"] }],
    });
    expect(plan.constraints.join(" ")).toContain("external prerequisite NAV-9");
    archived = true;
    expect((await run("plan-initiative", { initiative, issues: ["NAV-1"] })).candidates).toEqual(
      [],
    );
    archived = false;
    expect((await run("plan-initiative", { initiative, issues: ["EXT-1"] })).candidates).toEqual(
      [],
    );
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 90000);
