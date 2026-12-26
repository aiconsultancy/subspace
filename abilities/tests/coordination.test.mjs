import { expect, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { RunLog } from "suco/runs";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CoordinateFleet } from "../coordinate-fleet/contract.ts";
import { CoordinateFleetLive } from "../coordinate-fleet/live.ts";
import { PlanInitiative } from "../plan-initiative/contract.ts";
import { PrepareFleetBriefing } from "../prepare-fleet-briefing/contract.ts";

const initiative = "57ddf32c-68db-4c0a-aeba-60ff4216a8e1";
const input = { initiative, fleet: "survey", issue: "NAV-1", agent: "Test model 1" };
test("coordination requires an exact digest and selected actions for execution", () => {
  const valid = Schema.is(CoordinateFleet.contract.input);
  expect(valid(input)).toBe(true);
  expect(valid({ ...input, approval: { actions: "assign" } })).toBe(false);
  expect(valid({ ...input, actions: "all" })).toBe(false);
  expect(valid({ ...input, agent: "two\nlines" })).toBe(false);
});

test("preview, approval, concurrent updates, partial handover and replay stay isolated", async () => {
  const home = mkdtempSync(join(tmpdir(), "fleet-coordination-"));
  const file = join(home, "sent");
  const save = {
    SUBSPACE_HOME: process.env.SUBSPACE_HOME,
    SUBSPACE_TOKEN: process.env.SUBSPACE_TOKEN,
  };
  mkdirSync(join(home, "bin"));
  const me = { userId: "caller", kind: "human", displayName: "Pilot" };
  const captain = {
    userId: "captain",
    name: "Robin",
    available: true,
    rank: "captain",
    shipId: "ship",
    shipChannel: "#survey-robin",
    ircNick: "Robin",
  };
  const fleet = {
    id: "fleet",
    version: 1,
    agents: [captain],
    irc: { host: "irc.example.test", port: 6697, tls: true },
  };
  const row = {
    id: "issue",
    identifier: input.issue,
    version: 1,
    projectId: "project",
    type: "issue",
    state: { type: "unstarted" },
    archivedAt: null,
    blocked: false,
    readyForAgents: true,
    assignee: null,
  };
  const credentials = {
    agentId: "captain",
    enrolmentTokenId: "enrolled",
    revokedAt: null,
    scopes: ["api", "irc"],
    lastUsedAt: new Date().toISOString(),
  };
  const channel = { shipId: "ship", freshness: "current" };
  const plan = {
    initiative: {
      id: initiative,
      version: 1,
      name: "Example",
      archived: false,
      ancestorArchived: false,
      targetDate: null,
      fleetId: "fleet",
      status: "active",
      effectiveFleetIds: ["fleet"],
    },
    candidates: [{ identifier: input.issue, version: 1 }],
    gaps: [],
    sources: [],
  };
  const briefing = { channels: [channel], fleet, gaps: [], sources: [] };
  const queue = [];
  let patch = "competing",
    writes = 0,
    denied = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname.slice(7);
      if (req.headers.get("authorization") !== "Bearer fixture-only")
        return new Response(null, { status: 401 });
      if (req.method !== "GET") {
        writes++;
        if (req.method !== "PATCH" || path !== "/issues/NAV-1")
          return new Response(null, { status: 400 });
        const body = await req.json();
        if (
          body.assigneeId !== captain.userId ||
          body.version !== row.version ||
          patch === "competing"
        )
          return new Response(null, { status: 409 });
        row.version++;
        row.readyForAgents = false;
        row.assignee = { userId: captain.userId };
        plan.candidates[0].version = row.version;
        if (patch === "lost") return new Response(null, { status: 503 });
      }
      const routes = {
        "/me": me,
        ["/initiatives/" + initiative]: plan.initiative,
        "/me/initiatives": { items: [{ fleet }] },
        "/issues/NAV-1": row,
        "/projects/project": {
          id: "project",
          version: 1,
          archived: false,
          initiativeId: initiative,
          access: { canEditWork: true },
        },
        "/fleets/fleet": fleet,
        "/fleets/fleet/channel-statuses": { items: [channel] },
        "/agents/captain/credentials": { items: [credentials] },
        "/issues": { items: queue, nextCursor: null },
      };
      return routes[path] && !(denied && path === "/me/initiatives")
        ? Response.json(routes[path])
        : new Response(null, { status: 403 });
    },
  });
  try {
    process.env.SUBSPACE_HOME = home;
    delete process.env.SUBSPACE_TOKEN;
    writeFileSync(
      join(home, "bin/subspace_token.mjs"),
      `
      export const loadSettings=async()=>({apiUrl:"${server.url.origin}"});
      export const accessToken=async()=>"fixture-only";
      if(process.argv.includes("--describe"))console.log(JSON.stringify({api_url:"${server.url.origin}",sign_in:"pairing",hosted:true}));
    `,
    );
    writeFileSync(
      join(home, "bin/subspace_irc.mjs"),
      `
      import {appendFileSync,existsSync} from "node:fs";
      if(process.argv.includes("channels"))console.log("You are Pilot, IRC account pilot.\\n  #survey-robin  Ship");
      else if(process.argv.includes("say")) {
        appendFileSync("${file}",JSON.stringify(process.argv.slice(2))+"\\n");
        process.exit(3);
      } else if(existsSync("${home}/deny"))process.exit(1);
    `,
    );
    const layer = CoordinateFleetLive.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(PlanInitiative, () => Effect.succeed(plan)),
          Layer.succeed(PrepareFleetBriefing, () => Effect.succeed(briefing)),
          RunLog.layerNoop,
        ),
      ),
    );
    const run = (actions, approval) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const coordinate = yield* CoordinateFleet;
          return yield* coordinate({
            ...input,
            ...(actions ? { actions } : {}),
            ...(approval ? { approval } : {}),
          });
        }).pipe(Effect.provide(layer)),
      );
    const preview = await run();
    expect(preview).toMatchObject({
      assignment: "proposed",
      notification: "none",
      preview: { assigneeId: "captain", version: 1, message: null },
    });
    const approval = { digest: preview.digest, actions: "assign" };
    expect((await run("both", approval)).digest).toBeNull();
    channel.freshness = "stale";
    expect((await run("assign", approval)).preview).toBeNull();
    channel.freshness = "current";
    captain.available = false;
    expect((await run()).preview).toBeNull();
    captain.available = true;
    credentials.revokedAt = "yesterday";
    expect((await run()).preview).toBeNull();
    credentials.revokedAt = null;
    queue.push({ identifier: "NAV-2" });
    expect((await run()).preview).toBeNull();
    queue.length = 0;
    row.blocked = true;
    expect((await run()).preview).toBeNull();
    row.blocked = false;
    fleet.version++;
    expect((await run("assign", approval)).preview).toBeNull();
    fleet.version--;
    denied = true;
    await expect(run("both")).rejects.toBeDefined();
    denied = false;
    expect(writes).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect((await run("assign", approval)).assignment).toBe("refused");
    patch = "lost";
    expect((await run("assign", approval)).assignment).toBe("observed");
    expect((await run("assign", approval)).assignment).toBe("none");
    expect(writes).toBe(2);
    row.assignee = null;
    row.readyForAgents = true;
    row.version++;
    plan.candidates[0].version = row.version;
    patch = "ok";
    const both = await run("both");
    expect(both.preview.message).toBe(
      "[on behalf of Pilot (Test model 1)] Robin, please pick up NAV-1 and report any blockers.",
    );
    expect(existsSync(file)).toBe(false);
    writeFileSync(join(home, "deny"), "");
    expect(await run("both", { digest: both.digest, actions: "both" })).toMatchObject({
      assignment: "done",
      notification: "refused",
    });
    expect(existsSync(file)).toBe(false);
    rmSync(join(home, "deny"));
    const notify = await run("notify");
    const approved = { digest: notify.digest, actions: "notify" };
    expect((await run("notify", approved)).notification).toBe("uncertain");
    expect((await run("notify", approved)).notification).toBe("uncertain");
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
    expect(writes).toBe(3);
  } finally {
    for (const [name, value] of Object.entries(save))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 60000);
