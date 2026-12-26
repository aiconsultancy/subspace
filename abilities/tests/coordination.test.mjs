import { expect, test } from "bun:test";
import { Effect, Layer, Schema } from "effect";
import { collection } from "./collection.mjs";
import { fixture as packet, page, issue } from "./packet-fixture.mjs";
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

async function fixture(check) {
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
    name: "Survey",
    slug: "survey",
    version: 1,
    agents: [captain],
    irc: { host: "irc.example.test", port: 6697, tls: true },
  };
  const row = {
    ...issue,
    identifier: input.issue,
    version: 1,
    projectId: "project",
    type: "issue",
    state: { type: "unstarted", name: "Open" },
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
  const channel = {
    shipId: "ship",
    freshness: "current",
    confirmed: true,
    current: null,
    issueReferences: [],
    actions: [],
  };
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
  const second = { ...row, id: "second", identifier: "NAV-2" };
  plan.candidates.push({ identifier: second.identifier, version: 1 });
  const control = { patch: "ok", writes: 0, denied: false };
  const routesByIssue = { "/issues/NAV-1": row, "/issues/NAV-2": second };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname.slice(7);
      if (req.headers.get("authorization") !== "Bearer fixture-only")
        return new Response(null, { status: 401 });
      if (req.method !== "GET") {
        control.writes++;
        const row = routesByIssue[path];
        if (req.method !== "PATCH" || !row) return new Response(null, { status: 400 });
        const body = await req.json();
        if (
          body.assigneeId !== captain.userId ||
          body.version !== row.version ||
          control.patch === "competing"
        )
          return new Response(null, { status: 409 });
        if (control.patch === "unconfirmed") return new Response(null, { status: 503 });
        row.version++;
        row.readyForAgents = false;
        row.assignee = { userId: captain.userId };
        plan.candidates.find((c) => c.identifier === row.identifier).version = row.version;
        queue.push({ identifier: row.identifier });
        if (control.patch === "offline") writeFileSync(join(home, "deny"), "");
        if (control.patch === "lost") return new Response(null, { status: 503 });
      }
      if (path === "/initiatives/" + initiative + "/projects") return page([{ key: "NAV" }]);
      if (path === "/projects/NAV")
        return Response.json({
          ...(await packet("ok", path).json()),
          id: "project",
          name: "Survey",
          archived: false,
          status: "started",
          targetDate: null,
          health: null,
          leadName: "Lead",
        });
      if (path === "/issue-cycles" || path.endsWith("/milestones") || path === "/decisions")
        return page();
      if (path === "/me/initiatives" && control.drift && existsSync(join(home, "preflight")))
        return page([]);
      const routes = {
        "/me": me,
        ["/initiatives/" + initiative]: plan.initiative,
        "/me/initiatives": { items: [{ fleet }] },
        ...routesByIssue,
        "/projects/project": {
          id: "project",
          version: 1,
          archived: false,
          initiativeId: initiative,
          access: { canEditWork: true },
        },
        "/fleets/fleet": fleet,
        "/fleets/survey": fleet,
        "/fleets/fleet/channel-statuses": { items: [channel] },
        "/agents/captain/credentials": { items: [credentials] },
        "/issues": { items: queue, nextCursor: null },
      };
      if (!routes[path]) return packet("ok", path);
      return routes[path] && !(control.denied && path === "/me/initiatives")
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
      import {appendFileSync,existsSync,readFileSync} from "node:fs";
      const args=process.argv;
      const h=JSON.parse(process.env.SUBSPACE_HANDOVER);
      if (h.userId!=="caller"||h.nick!=="Robin"||h.server.host!=="irc.example.test")process.exit(1);
      if(args.includes("say")) {
        if(existsSync("${home}/refused"))process.exit(4);
        appendFileSync("${file}",JSON.stringify(args.slice(2))+"\\n");
        if(existsSync("${home}/echo")){
          const prefix="[on behalf of "+args[args.indexOf("--for")+1]+" ("+args[args.indexOf("--as")+1]+")] ";
          appendFileSync("${home}/history",prefix+args.at(-1)+"\\n");
        }
        process.exit(3);
      }
      if(existsSync("${home}/deny"))process.exit(1);
      appendFileSync("${home}/preflight","ok");
      const history=existsSync("${home}/history")?readFileSync("${home}/history","utf8").split("\\n"):[];
      console.log(JSON.stringify({observed:history.includes(h.message)}));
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
    const run = (actions, approval, issue = input.issue) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const coordinate = yield* CoordinateFleet;
          return yield* coordinate({
            ...input,
            issue,
            ...(actions ? { actions } : {}),
            ...(approval ? { approval } : {}),
          });
        }).pipe(Effect.provide(layer)),
      );
    const approve = (result, actions = "assign") => ({ digest: result.digest, actions });
    const sends = () =>
      existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0;
    await check({
      origin: server.url.origin,
      me,
      home,
      run,
      approve,
      sends,
      row,
      plan,
      control,
      queue,
      credentials,
      captain,
      channel,
      fleet,
      briefing,
    });
  } finally {
    for (const [name, value] of Object.entries(save))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}

test(
  "preview rejects stale plans, blocked work, denied routes and inactive captains",
  () =>
    fixture(async ({ run, approve, channel, captain, credentials, queue, row, control, sends }) => {
      const preview = await run();
      expect(preview).toMatchObject({
        assignment: "proposed",
        notification: "none",
        preview: { assigneeId: "captain", version: 1, message: null },
      });
      const approval = approve(preview);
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
      captain.name = "Changed";
      expect((await run("assign", approval)).preview).toBeNull();
      control.denied = true;
      expect((await run("both")).reasons).toContain("No matching authorised TLS fleet route.");
      expect(control.writes).toBe(0);
      expect(sends()).toBe(0);
    }),
  30000,
);

test(
  "unrelated roster edits and missing fleet reporting pages do not change the proposal",
  () =>
    fixture(async ({ run, approve, briefing, fleet, control }) => {
      const approval = approve(await run());
      fleet.version++;
      fleet.agents.push({ ...fleet.agents[0], userId: "other", available: false });
      briefing.gaps.push({ path: "/issues", reason: "more" });
      control.patch = "competing";
      expect((await run("assign", approval)).assignment).toBe("refused");
      control.patch = "lost";
      expect((await run("assign", approval)).assignment).toBe("observed");
      expect((await run("assign", approval)).assignment).toBe("none");
      expect(control.writes).toBe(2);
    }),
  30000,
);

test(
  "different approved issues competing for one captain cannot both assign",
  () =>
    fixture(async ({ run, approve, control }) => {
      const issues = ["NAV-1", "NAV-2"];
      const previews = await Promise.all(issues.map((issue) => run("assign", undefined, issue)));
      expect(previews.map((p) => p.assignment)).toEqual(["proposed", "proposed"]);
      const results = await Promise.all(
        issues.map((issue, i) => run("assign", approve(previews[i]), issue)),
      );
      expect(results.filter((x) => x.assignment === "done")).toHaveLength(1);
      expect(control.writes).toBe(1);
    }),
  30000,
);

test(
  "failed notification can be approved separately and a lost acknowledgement stops replay",
  () =>
    fixture(async ({ run, approve, home, sends, control }) => {
      const both = await run("both");
      expect(both.preview.message).toBe(
        "[on behalf of Pilot (Test model 1)] Robin, please pick up NAV-1 (v2) and report any blockers.",
      );
      control.patch = "offline";
      expect(await run("both", approve(both, "both"))).toMatchObject({
        assignment: "done",
        notification: "refused",
      });
      expect(sends()).toBe(0);
      rmSync(join(home, "deny"));
      const approved = approve(await run("notify"), "notify");
      expect((await run("notify", approved)).notification).toBe("uncertain");
      expect((await run("notify", approved)).notification).toBe("uncertain");
      expect(sends()).toBe(1);
      expect(control.writes).toBe(1);
    }),
  30000,
);

test(
  "history needs the exact attributed sender and version, across both and notify retries",
  () =>
    fixture(async ({ run, approve, home, sends, queue, row, plan }) => {
      const both = await run("both");
      const { message } = both.preview;
      writeFileSync(
        join(home, "history"),
        "<other> " + message + "\n<pilot> quote " + message + "\n",
      );
      writeFileSync(join(home, "echo"), "");
      expect((await run("both", approve(both, "both"))).notification).toBe("observed");
      const again = approve(await run("notify"), "notify");
      expect((await run("notify", again)).notification).toBe("observed");
      expect(sends()).toBe(1);
      queue.length = 0;
      row.assignee = null;
      row.readyForAgents = true;
      plan.candidates[0].version = ++row.version;
      const reopened = await run("both");
      expect((await run("both", approve(reopened, "both"))).notification).toBe("observed");
      expect(sends()).toBe(2);
    }),
  30000,
);

test(
  "an unconfirmed assignment keeps the captain reserved across fresh approvals",
  () =>
    fixture(async ({ run, approve, control }) => {
      control.patch = "unconfirmed";
      const first = await run();
      expect((await run("assign", approve(first))).assignment).toBe("uncertain");
      const second = await run("assign", undefined, "NAV-2");
      expect((await run("assign", approve(second), "NAV-2")).assignment).toBe("refused");
      expect(control.writes).toBe(1);
    }),
  30000,
);

test(
  "denied IRC preflight stops both actions before PATCH",
  () =>
    fixture(async ({ run, approve, home, control, sends }) => {
      const both = await run("both");
      writeFileSync(join(home, "deny"), "");
      expect(await run("both", approve(both, "both"))).toMatchObject({
        assignment: "none",
        notification: "refused",
      });
      expect(control.writes).toBe(0);
      expect(sends()).toBe(0);
    }),
  30000,
);

test(
  "route change after IRC preflight prevents assignment",
  () =>
    fixture(async ({ run, approve, control, sends }) => {
      const both = await run("both");
      control.drift = true;
      expect((await run("both", approve(both, "both"))).assignment).toBe("refused");
      expect(control.writes).toBe(0);
      expect(sends()).toBe(0);
    }),
  30000,
);

test(
  "service identities cannot coordinate",
  () =>
    fixture(async ({ run, me }) => {
      me.kind = "agent";
      expect((await run()).preview).toBeNull();
    }),
  30000,
);

test(
  "installed coordinator uses the real plan, project, issue and fleet reads",
  () =>
    fixture(async ({ home, origin, approve, control }) => {
      const { cli, revision } = collection(home);
      await cli({}, "add", revision, "coordinate-fleet");
      const run = (args) =>
        cli(
          { SUBSPACE_TOKEN: "fixture-only", SUBSPACE_API_URL: origin },
          "run",
          "example/coordinate-fleet",
          "--input",
          JSON.stringify({ ...input, ...args }),
        );
      expect((await run({ actions: "both" })).reasons).toContain(
        "Use the paired account without a token override for IRC.",
      );
      const preview = await run({});
      expect(preview).toMatchObject({
        preview: { issue: "NAV-1", captain: "Robin", version: 1, handoverVersion: 2 },
      });
      expect(await run({ approval: approve(preview) })).toMatchObject({ assignment: "done" });
      expect(control.writes).toBe(1);
    }),
  30000,
);

test(
  "definitive pre-send refusal releases the reservation for a fresh approval",
  () =>
    fixture(async ({ run, approve, home, sends }) => {
      const both = await run("both");
      writeFileSync(join(home, "refused"), "");
      expect(await run("both", approve(both, "both"))).toMatchObject({
        assignment: "done",
        notification: "refused",
      });
      expect(sends()).toBe(0);
      rmSync(join(home, "refused"));
      writeFileSync(join(home, "echo"), "");
      const fresh = await run("notify");
      expect((await run("notify", approve(fresh, "notify"))).notification).toBe("observed");
      expect(sends()).toBe(1);
    }),
  30000,
);
