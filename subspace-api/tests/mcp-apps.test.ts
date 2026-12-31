import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { mintDevToken } from "../src/auth";
import { config, mcpApps } from "../src/config";
import { openSqlite } from "../src/db/sqlite";
import { agentNameValues } from "../src/db/sqlite-agent-name";
import { notesLimit } from "../src/decision-constants";
import { organisations, users } from "../src/db/sqlite-schema";
import {
  decisionText,
  declaresViews,
  issueListText,
  issueText,
  loadViews,
  viewMimeType,
} from "../src/mcp-apps";
import { newSession } from "../src/mcp-sessions";
import { mcpTools } from "../src/mcp-tools";
import { storage } from "../src/storage";
import { isolatedSqliteDatabase } from "./local-sqlite";

const html = "<!doctype html><title>Example view</title><p>Example</p>";
const sha = createHash("sha256").update(html).digest("hex");
const viewUri = `ui://subspace/views/v1/${sha}.html`;
const web = "https://subspace.example.com";

describe("MCP_APPS_WEB_URL", () => {
  const webOrigin = (env: NodeJS.ProcessEnv) => mcpApps(env).webOrigin;

  test("takes an HTTPS origin, or nothing", () => {
    expect(webOrigin({})).toBeNull();
    expect(webOrigin({ MCP_APPS_WEB_URL: " " })).toBeNull();
    expect(webOrigin({ MCP_APPS_WEB_URL: web })).toBe(web);
    expect(webOrigin({ MCP_APPS_WEB_URL: "https://subspace.example.com:8443" })).toBe(
      "https://subspace.example.com:8443",
    );
  });

  test("refuses anything but an HTTPS origin", () => {
    for (const value of [
      "http://subspace.example.com",
      "https://subspace.example.com/",
      "https://subspace.example.com/app",
      "https://subspace.example.com?next=1",
      "https://Subspace.example.com",
      "subspace.example.com",
      "ui://subspace",
    ]) {
      let refusal = "";
      try {
        webOrigin({ MCP_APPS_WEB_URL: value });
      } catch (error) {
        refusal = (error as Error).message;
      }
      expect([value, refusal]).toEqual([
        value,
        expect.stringContaining("MCP_APPS_WEB_URL must be the web app's HTTPS origin"),
      ]);
    }
  });
});

describe("the view bundle", () => {
  let directory: string;
  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "subspace-mcp-apps-"));
    await writeFile(join(directory, "views.html"), html);
    await writeFile(join(directory, "empty.html"), "");
  });
  afterAll(() => rm(directory, { recursive: true, force: true }));

  const load = (name: string) =>
    Effect.runSync(loadViews({ bundlePath: join(directory, name), webOrigin: web }));

  test("is named by the SHA-256 of its bytes", () => {
    expect(load("views.html")).toEqual({ bundle: { uri: viewUri, html }, webOrigin: web });
  });

  test("is absent when the file is missing or empty", () => {
    expect(load("missing.html")).toEqual({ bundle: null, webOrigin: web });
    expect(load("empty.html")).toEqual({ bundle: null, webOrigin: web });
  });

  test("is read from MCP_APPS_BUNDLE, relative to the working directory", () => {
    expect(mcpApps({ MCP_APPS_BUNDLE: join(directory, "views.html") }).bundlePath).toBe(
      join(directory, "views.html"),
    );
    expect(mcpApps({ MCP_APPS_BUNDLE: "views.html" }).bundlePath).toBe(
      join(process.cwd(), "views.html"),
    );
    expect(mcpApps({}).bundlePath).toEndWith(join("dist", "mcp-apps", "subspace-views.html"));
  });
});

describe("text summaries", () => {
  const person = { displayName: "Ouzel" };
  const issue = {
    identifier: "NAV-12",
    title: "Retry IRC reconnects",
    state: { name: "In progress" },
    priority: 2,
    assignee: person,
    summary: "Reconnect with backoff.",
  };

  test("give an issue on one line, with its link when the web app is known", () => {
    expect(issueText(issue, null)).toBe(
      "NAV-12 · Retry IRC reconnects · In progress · High · Ouzel\nReconnect with backoff.",
    );
    expect(issueText({ ...issue, summary: null, assignee: null, priority: 0 }, web)).toBe(
      `NAV-12 · Retry IRC reconnects · In progress · No priority · Unassigned\n${web}/issues/NAV-12`,
    );
  });

  test("list issues with linked identifiers and the next cursor", () => {
    expect(issueListText("Your queue", { items: [issue], nextCursor: "next" }, web)).toBe(
      `Your queue:\n- [NAV-12](${web}/issues/NAV-12) · Retry IRC reconnects · In progress · High · Ouzel\nMore: cursor next`,
    );
    expect(issueListText("Issues", { items: [], nextCursor: null }, null)).toBe(
      "Issues: no issues.",
    );
  });

  test("give a proposal's options, its recommendation and how to answer", () => {
    const decision = {
      identifier: "D-00042-EXA",
      title: "Choose a retry policy",
      status: "proposed",
      version: 4,
      canAnswer: true,
      assignee: person,
      selectedOptionId: null,
      choices: {
        recommendedOptionId: "fixed",
        options: [
          { id: "fixed", label: "Fixed delay" },
          { id: "exponential", label: "Exponential backoff" },
        ],
      },
    };
    expect(decisionText(decision, web)).toBe(
      [
        "D-00042-EXA · Choose a retry policy · Proposed · Assigned to Ouzel",
        "Options:",
        "- fixed: Fixed delay (recommended)",
        "- exponential: Exponential backoff",
        "To answer at version 4 with subspace_set_decision_status, accept one option by its ID, or reject the proposal.",
        `${web}/decisions/D-00042-EXA`,
      ].join("\n"),
    );
    expect(
      decisionText({ ...decision, status: "accepted", selectedOptionId: "exponential" }, null),
    ).toBe(
      "D-00042-EXA · Choose a retry policy · Accepted · Assigned to Ouzel\nSelected: Exponential backoff",
    );
    expect(decisionText({ ...decision, canAnswer: false, choices: null }, null)).toContain(
      "You cannot answer this decision.",
    );
  });
});

test("the view tools advertise one flat selector and their view metadata", () => {
  const { inputSchema } = mcpTools.subspace_show;
  expect(inputSchema).toMatchObject({
    type: "object",
    required: ["view"],
    additionalProperties: false,
    properties: {
      view: { enum: ["issue", "queue", "issues", "decision", "decisions"] },
      issue: expect.any(Object),
      limit: expect.any(Object),
      cursor: expect.any(Object),
      filters: { anyOf: [expect.any(Object), expect.any(Object)] },
      decisionId: expect.any(Object),
    },
  });
  expect(mcpTools.subspace_show.annotations.readOnlyHint).toBe(true);
  expect(mcpTools.subspace_answer_decision.annotations.readOnlyHint).toBe(false);
  expect(mcpTools.subspace_answer_decision.description).toContain("subspace_set_decision_status");
  expect(mcpTools.subspace_answer_decision.description).toContain("approval rule version");
  // One flat object, as Claude refuses a top-level union, with each note in its own field.
  const answer = mcpTools.subspace_answer_decision.inputSchema;
  expect(answer).toMatchObject({
    type: "object",
    required: ["decisionId", "version", "status"],
    additionalProperties: false,
    properties: {
      approvalRuleVersion: { type: "string", format: "uuid" },
      answerNotes: { maxLength: notesLimit },
      revisionNotes: { maxLength: notesLimit },
    },
  });
  expect(answer).not.toHaveProperty("anyOf");
  expect(answer).not.toHaveProperty("oneOf");
  expect(answer).not.toHaveProperty("properties.notes");
});

test("a host declares MCP Apps with the extension and the view's MIME type", () => {
  const declaring = (ui: unknown) => ({ extensions: { "io.modelcontextprotocol/ui": ui } });
  expect(declaresViews(declaring({ mimeTypes: [viewMimeType] }))).toBe(true);
  expect(
    declaresViews({
      roots: {},
      extensions: {
        "io.modelcontextprotocol/ui": { mimeTypes: ["text/html", viewMimeType] },
        "example.com/other": {},
      },
    }),
  ).toBe(true);
  for (const capabilities of [
    undefined,
    null,
    {},
    { extensions: {} },
    { extensions: { "example.com/other": { mimeTypes: [viewMimeType] } } },
    declaring({}),
    declaring({ mimeTypes: [] }),
    declaring({ mimeTypes: ["text/html"] }),
    declaring({ mimeTypes: viewMimeType }),
  ]) {
    expect([capabilities, declaresViews(capabilities)]).toEqual([capabilities, false]);
  }
});

// The whole path over MCP, on a SQLite API with the view built and the web app configured.
describe("MCP Apps over the API", () => {
  const organisationId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const captainId = crypto.randomUUID();
  const bystanderId = crypto.randomUUID();
  const elsewhereId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  const externalId = "mcp-apps";
  const signingKey = crypto.getRandomValues(new Uint8Array(32));
  const ui = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [viewMimeType] } } };
  let fixture: Awaited<ReturnType<typeof isolatedSqliteDatabase>>;
  let scope: Scope.Closeable;
  let bound: number;
  let owner: string;
  let captain: string;
  /** A fleet agent that records no decision here, so it may not read a person's comment. */
  let bystander: string;
  let outsider: string;
  /** The owner's session from a host that declared MCP Apps, which requests carry by default. */
  let card: string;

  beforeAll(async () => {
    fixture = await isolatedSqliteDatabase();
    const bundlePath = join(dirname(fixture.path), "subspace-views.html");
    await writeFile(bundlePath, html);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const db = yield* openSqlite(fixture.path);
          yield* db.insert(organisations).values([
            { id: organisationId, provider: "dev", externalId },
            { id: elsewhereId, provider: "dev", externalId: "mcp-apps-elsewhere" },
          ]);
          yield* db.insert(users).values([
            {
              id: ownerId,
              organisationId,
              subject: "owner@example.com",
              displayName: "Owner",
              role: "admin",
            },
            {
              id: captainId,
              organisationId,
              subject: "captain@example.com",
              ...agentNameValues({ name: "Kestrel" }),
              agentRank: "captain",
              agentFleet: "Example fleet",
              agentModel: "Example model",
              registeredById: ownerId,
            },
            {
              id: bystanderId,
              organisationId,
              subject: "bystander@example.com",
              ...agentNameValues({ name: "Plover" }),
              agentRank: "captain",
              agentFleet: "Example fleet",
              agentModel: "Example model",
              registeredById: ownerId,
            },
            {
              id: outsiderId,
              organisationId: elsewhereId,
              subject: "outsider@example.com",
              displayName: "Outsider",
              role: "admin",
            },
          ]);
        }),
      ),
    );
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    bound = probe.port!;
    probe.stop(true);
    scope = await Effect.runPromise(Scope.make());
    const options = config({
      DATABASE_BACKEND: "sqlite",
      SQLITE_DATABASE_PATH: fixture.path,
      NODE_ENV: "development",
      AUTH_PROVIDERS: "dev",
      ENABLE_DEV_AUTH: "true",
      PORT: String(bound),
      MCP_APPS_BUNDLE: bundlePath,
      MCP_APPS_WEB_URL: web,
    });
    await Effect.runPromise(
      Layer.buildWithScope(
        server(options, signingKey, {
          store: storage({ STORAGE_PATH: join(dirname(fixture.path), "blobs") }),
        }),
        scope,
      ),
    );
    owner = await mintDevToken(signingKey, "owner@example.com", externalId);
    captain = await mintDevToken(signingKey, "captain@example.com", externalId);
    bystander = await mintDevToken(signingKey, "bystander@example.com", externalId);
    outsider = await mintDevToken(signingKey, "outsider@example.com", "mcp-apps-elsewhere");
    const project = await fetch(`http://127.0.0.1:${bound}/api/v1/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Example project", key: "EXA" }),
    });
    expect(project.status).toBe(201);
    card = (await initialize(ui)).session!;
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  });

  type Rpc = {
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  };
  /** Who sends a request: the member's token, and the session ID it carries, or none for null. */
  type Caller = { token?: string; session?: string | null; protocol?: string };
  const send = (
    method: string,
    body?: Record<string, unknown>,
    { token = owner, session = card, protocol = "2025-11-25" }: Caller = {},
  ) =>
    fetch(`http://127.0.0.1:${bound}/mcp`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": protocol,
        ...(session === null ? {} : { "Mcp-Session-Id": session }),
      },
      body: body && JSON.stringify(body),
    });
  async function rpc(method: string, params: Record<string, unknown> = {}, caller: Caller = {}) {
    const response = await send("POST", { jsonrpc: "2.0", id: 1, method, params }, caller);
    expect(response.status).toBe(200);
    return (await response.json()) as Rpc;
  }
  /**
   * A new session's initialize from a host declaring `capabilities`, sent with `session` (none by
   * default): its result and session ID.
   */
  async function initialize(capabilities: unknown, session: string | null = null) {
    const response = await send(
      "POST",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities,
          clientInfo: { name: "Example host", version: "1.0.0" },
        },
      },
      { session },
    );
    expect(response.status).toBe(200);
    const { result } = (await response.json()) as Rpc;
    return { result, session: response.headers.get("mcp-session-id") };
  }
  type ToolResult<T> = {
    content: { type: string; text: string }[];
    structuredContent: T;
    isError: boolean;
  };
  const tool = async <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
    caller: Caller = {},
  ) => (await rpc("tools/call", { name, arguments: args }, caller)).result as ToolResult<T>;
  /** Session IDs of shapes this server does not make. */
  const unknownSessions = [
    "not-a-session",
    `${newSession()}A`,
    `${"A".repeat(22)}.1796950000.${"B".repeat(43)}`,
  ];
  const toolNames = async (caller: Caller = {}) =>
    ((await rpc("tools/list", {}, caller)).result as { tools: { name: string }[] }).tools.map(
      ({ name }) => name,
    );
  type Envelope = {
    schemaVersion: number;
    view: string;
    query: Record<string, unknown>;
    result: Record<string, unknown> & { items?: Record<string, unknown>[] };
    viewer: { id: string; kind: string };
    links: { web: string | null };

    answerTool: boolean;
  };

  test("initialize offers the view extension to every host and a session only to one that declares it", async () => {
    const extension = {
      tools: {},
      resources: {},
      extensions: { "io.modelcontextprotocol/ui": {} },
    };
    const declared = await initialize(ui);
    expect(declared.result?.capabilities).toEqual(extension);
    expect(declared.session).toMatch(/^ui\.[\w-]{22}$/u);
    expect(declared.session).not.toBe(card);
    for (const capabilities of [{}, { extensions: { "io.modelcontextprotocol/ui": {} } }]) {
      const other = await initialize(capabilities);
      expect(other.result?.capabilities).toEqual(extension);
      expect(other.session).toBeNull();
    }
  });

  test("outside such a session, the view is offered but not its answer tool", async () => {
    const plain = { session: null };
    const listed = async (caller: Caller) =>
      (
        (await rpc("tools/list", {}, caller)).result as {
          tools: { name: string; _meta?: unknown }[];
        }
      ).tools;
    const tools = await listed(plain);
    const show = tools.find(({ name }) => name === "subspace_show");
    const inSession = (await listed({})).find(({ name }) => name === "subspace_show");
    expect(show?._meta).toBeDefined();
    expect(show?._meta).toEqual(inSession?._meta);
    expect(tools.map(({ name }) => name)).not.toContain("subspace_answer_decision");
    expect((await rpc("resources/list", {}, plain)).result).toEqual(
      (await rpc("resources/list", {})).result,
    );
    expect((await rpc("resources/read", { uri: viewUri }, plain)).result).toBeDefined();
    const answer = await rpc(
      "tools/call",
      {
        name: "subspace_answer_decision",
        arguments: { decisionId: "D-00001-EXA", version: 1, status: "accepted" },
      },
      plain,
    );
    expect(answer.error?.code).toBe(-32602);
    const shown = await tool<Envelope>("subspace_show", { view: "queue" }, plain);
    expect(shown.isError).toBe(false);
    expect(shown.content).toEqual([{ type: "text", text: expect.stringMatching(/^Your queue/u) }]);
    expect(shown.structuredContent).toMatchObject({
      schemaVersion: 1,
      view: "queue",
      viewer: { id: ownerId, kind: "human" },
      links: { web },
      answerTool: false,
    });
  });

  test("any replica serves a session ID of the shape this API makes, and refuses others", async () => {
    // The ID holds no state and no secret, so one another replica made serves here too.
    expect(await toolNames({ session: newSession() })).toContain("subspace_answer_decision");
    for (const session of unknownSessions) {
      const response = await send(
        "POST",
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { session },
      );
      expect([session, response.status]).toEqual([session, 404]);
      expect(await response.json()).toMatchObject({
        status: 404,
        detail: "The MCP session is unknown. Start a new one with initialize.",
      });
    }
  });

  test("every request with an unusable session ID gets 404, except initialize", async () => {
    const [unknown] = unknownSessions;
    const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
    expect((await send("POST", notification)).status).toBe(202);
    expect((await send("POST", notification, { session: unknown })).status).toBe(404);
    // GET would open a stream and DELETE end a session: neither is offered, so both answer 405.
    for (const method of ["GET", "DELETE"]) {
      for (const session of [card, null]) {
        const response = await send(method, undefined, { session });
        expect([method, response.status, response.headers.get("allow")]).toEqual([
          method,
          405,
          "POST",
        ]);
      }
      expect([method, (await send(method, undefined, { session: unknown })).status]).toEqual([
        method,
        404,
      ]);
    }
    expect(await toolNames()).toContain("subspace_answer_decision");
    // An empty header carries no session ID.
    expect(await toolNames({ session: "" })).not.toContain("subspace_answer_decision");
    // A new session's initialize ignores an unknown ID rather than refusing it.
    expect((await initialize(ui, unknown)).session).toMatch(/^ui\./u);
  });

  test("tools/list names the view on the view tools only", async () => {
    const { tools } = (await rpc("tools/list")).result as {
      tools: { name: string; _meta?: unknown }[];
    };
    expect(tools.find(({ name }) => name === "subspace_show")?._meta).toEqual({
      ui: { resourceUri: viewUri, visibility: ["model", "app"] },
    });
    expect(tools.find(({ name }) => name === "subspace_answer_decision")?._meta).toEqual({
      ui: { resourceUri: viewUri, visibility: ["app"] },
    });
    expect(tools.find(({ name }) => name === "subspace_get_issue")).not.toHaveProperty("_meta");
  });

  test("the view is the one resource, readable by its URI only", async () => {
    const ui = { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } };
    expect((await rpc("resources/list")).result).toEqual({
      resources: [expect.objectContaining({ uri: viewUri, mimeType: viewMimeType, _meta: { ui } })],
    });
    expect((await rpc("resources/templates/list")).result).toEqual({ resourceTemplates: [] });
    expect((await rpc("resources/read", { uri: viewUri })).result).toEqual({
      contents: [
        { uri: viewUri, mimeType: "text/html;profile=mcp-app", text: html, _meta: { ui } },
      ],
    });
    const stale = "ui://subspace/views/v1/0000.html";
    expect((await rpc("resources/read", { uri: stale })).error).toEqual({
      code: -32002,
      message: "Resource not found.",
      data: { uri: stale },
    });
    expect((await rpc("resources/read")).error?.code).toBe(-32602);
  });

  test("subspace_show shows an issue, the queue and a list as text and an envelope", async () => {
    const created = await tool<{ identifier: string }>("subspace_create_issue", {
      project: "EXA",
      title: "Retry IRC reconnects",
      summary: "Reconnect with backoff.",
      priority: 2,
      assigneeId: ownerId,
    });
    expect(created.isError).toBe(false);
    const { identifier } = created.structuredContent;
    expect(created.structuredContent).toMatchObject({
      identifier,
      title: "Retry IRC reconnects",
      version: 1,
    });
    expect(created.structuredContent).not.toHaveProperty("children");
    expect(JSON.parse(created.content[0]!.text)).toEqual(created.structuredContent);

    const shown = await tool<Envelope>("subspace_show", { view: "issue", issue: identifier });
    expect(shown.isError).toBe(false);
    expect(shown.content).toHaveLength(1);
    expect(shown.content[0]!.text).toMatch(
      new RegExp(`^${identifier} · Retry IRC reconnects · .+ · High · Owner\\n`),
    );
    expect(shown.content[0]!.text).toEndWith(`${web}/issues/${identifier}`);
    expect(shown.structuredContent).toEqual({
      schemaVersion: 1,
      view: "issue",
      query: { view: "issue", issue: identifier },
      result: expect.objectContaining({ identifier, title: "Retry IRC reconnects" }),
      viewer: { id: ownerId, kind: "human" },
      links: { web },
      answerTool: true,
    });
    const read = await tool("subspace_get_issue", { issue: identifier });
    expect(shown.structuredContent.result).toEqual(read.structuredContent);
    expect(JSON.parse(read.content[0]!.text)).toEqual(read.structuredContent);
    const legacy = await tool(
      "subspace_get_issue",
      { issue: identifier },
      { protocol: "2025-03-26" },
    );
    expect(legacy.content).toEqual(read.content);
    expect(legacy).not.toHaveProperty("structuredContent");

    const queue = await tool<Envelope>("subspace_show", { view: "queue", limit: 5 });
    expect(queue.structuredContent.query).toEqual({ view: "queue", limit: 5 });
    expect(queue.structuredContent.result.items?.map((item) => item.identifier)).toEqual([
      identifier,
    ]);
    expect(queue.content[0]!.text).toStartWith(`Your queue:\n- [${identifier}](${web}/issues/`);

    const listed = await tool<Envelope>("subspace_show", {
      view: "issues",
      filters: { project: "EXA", q: "reconnects" },
    });
    expect(listed.isError).toBe(false);
    expect(listed.structuredContent.result.items).toHaveLength(1);
    expect(listed.content[0]!.text).toStartWith("Issues:\n");
  });

  test("an issue update returns the current version without echoing the issue text", async () => {
    const catalogue = (await rpc("tools/list")).result as {
      tools: { name: string; outputSchema?: { required?: string[] } }[];
    };
    expect(
      catalogue.tools.find(({ name }) => name === "subspace_update_issue")?.outputSchema?.required,
    ).toContain("version");
    const description = "Technical notes for this issue. ".repeat(1000).trim();
    const created = await tool<{ identifier: string; version: number }>("subspace_create_issue", {
      project: "EXA",
      title: "Receipt size fixture",
      summary: "Check that an edit gives the next version.",
      description,
    });
    const { identifier, version } = created.structuredContent;
    const updated = await tool<{ version: number }>("subspace_update_issue", {
      issue: identifier,
      changes: { version, priority: 2 },
    });
    expect(updated.structuredContent).toMatchObject({
      identifier,
      priority: 2,
      version: version + 1,
    });
    expect(updated.structuredContent).not.toHaveProperty("description");
    expect(JSON.parse(updated.content[0]!.text)).toEqual(updated.structuredContent);
    expect(Buffer.byteLength(JSON.stringify(updated))).toBeLessThan(1600);
    const next = await tool("subspace_update_issue", {
      issue: identifier,
      changes: { version: updated.structuredContent.version, priority: 3 },
    });
    expect(next.structuredContent).toMatchObject({ priority: 3, version: version + 2 });
    const read = await tool("subspace_get_issue", { issue: identifier });
    expect(read.structuredContent.description).toBe(description);
  });

  test("subspace_show refuses fields of another view and keeps the caller's access", async () => {
    for (const args of [
      { view: "issue", issue: "EXA-1", decisionId: "D-00001-EXA" },
      { view: "queue", filters: {} },
      { view: "decision", decisionId: "D-00001-EXA", limit: 1 },
    ]) {
      const refused = await tool<{ status: number; detail: string }>("subspace_show", args);
      expect(refused.isError).toBe(true);
      expect(refused.structuredContent).toMatchObject({
        status: 400,
        detail: expect.stringContaining(`The ${args.view} view does not take`),
      });
    }
    const missing = await tool<{ status: number }>("subspace_show", { view: "issue" });
    expect(missing.structuredContent.status).toBe(400);
    const badFilter = await tool<{ status: number }>("subspace_show", {
      view: "decisions",
      filters: { parent: "EXA-1" },
    });
    expect(badFilter.structuredContent.status).toBe(400);
    const unknownView = await tool<{ status: number }>("subspace_show", { view: "board" });
    expect(unknownView.structuredContent.status).toBe(400);
    const foreign = await tool<{ status: number }>(
      "subspace_show",
      { view: "issue", issue: "EXA-1" },
      { token: outsider, session: null },
    );
    expect(foreign.isError).toBe(true);
    expect(foreign.structuredContent.status).toBe(404);
  });

  test("a decision is shown without its comment and answered from the view at its version", async () => {
    const logged = await tool<{ identifier: string; version: number }>("subspace_log_decision", {
      project: "EXA",
      title: "Adopt the retry policy",
      decidedOn: "2026-12-10",
      decision: "Retry with backoff.",
      status: "proposed",
    });
    expect(logged.isError).toBe(false);
    const { identifier, version } = logged.structuredContent;

    const shown = await tool<Envelope>("subspace_show", {
      view: "decision",
      decisionId: identifier,
    });
    expect(shown.structuredContent.result).toMatchObject({ identifier, status: "proposed" });
    expect(shown.structuredContent.result).not.toHaveProperty("answerNotes");
    expect(shown.content[0]!.text).toBe(
      [
        `${identifier} · Adopt the retry policy · Proposed`,
        `To answer at version ${version} with subspace_set_decision_status, accept or reject it.`,
        `${web}/decisions/${identifier}`,
      ].join("\n"),
    );
    const listed = await tool<Envelope>("subspace_show", {
      view: "decisions",
      filters: { project: "EXA", status: ["proposed"] },
    });
    expect(listed.structuredContent.result.items?.map((item) => item.identifier)).toEqual([
      identifier,
    ]);
    expect(listed.structuredContent.result.items?.[0]).not.toHaveProperty("answerNotes");

    // Both answer tools pass the approval rule version to the decision write, which checks it:
    // this proposal is under no reviewer rule, so a vote naming one is stale.
    for (const name of ["subspace_answer_decision", "subspace_set_decision_status"]) {
      const ruled = await tool<{ status: number; detail: string; currentVersion: number }>(name, {
        decisionId: identifier,
        version,
        status: "accepted",
        approvalRuleVersion: crypto.randomUUID(),
        ...(name === "subspace_set_decision_status" && {
          onBehalf: { agentModel: "Claude Opus 5.5" },
        }),
      });
      expect([name, ruled.isError]).toEqual([name, true]);
      expect(ruled.structuredContent).toMatchObject({
        status: 409,
        detail: "The approval rule changed. Read the current decision before voting.",
        currentVersion: version,
      });
    }

    const answered = await tool<Envelope>("subspace_answer_decision", {
      decisionId: identifier,
      version,
      status: "accepted",
      answerNotes: "Agreed.",
    });
    expect(answered.isError).toBe(false);
    expect(answered.structuredContent).toEqual({
      schemaVersion: 1,
      view: "decision",
      query: { view: "decision", decisionId: identifier },
      result: expect.objectContaining({ identifier, status: "accepted", version: version + 1 }),
      viewer: { id: ownerId, kind: "human" },
      links: { web },
      answerTool: true,
    });
    expect(answered.structuredContent.result).not.toHaveProperty("answerNotes");
    expect(answered.content[0]!.text).toStartWith(
      `${identifier} · Adopt the retry policy · Accepted`,
    );
    const detail = await fetch(`http://127.0.0.1:${bound}/api/v1/decisions/${identifier}`, {
      headers: { Authorization: `Bearer ${owner}` },
    });
    expect(await detail.json()).toMatchObject({
      status: "accepted",
      answerNotes: "Agreed.",
      answerProvenance: { channel: "mcpApp", agentModel: null, evidenceExcerpt: null },
    });

    // A card drawn before the answer still offers it, at the version it showed.
    const stale = await tool<{ status: number; currentVersion: number }>(
      "subspace_answer_decision",
      { decisionId: identifier, version, status: "rejected" },
    );
    expect(stale.isError).toBe(true);
    expect(stale.structuredContent).toMatchObject({ status: 409, currentVersion: version + 1 });
  });

  test("a person answers a proposal with options from the card, or through their agent", async () => {
    const choices = {
      options: [
        { id: "listen", label: "Postgres LISTEN/NOTIFY" },
        { id: "streams", label: "Redis streams" },
      ],
      recommendedOptionId: "listen",
    };
    const propose = async (title: string) => {
      const logged = await tool<{ identifier: string; version: number }>("subspace_log_decision", {
        project: "EXA",
        title,
        decidedOn: "2026-12-10",
        decision: "Pick the event transport.",
        status: "proposed",
        choices,
      });
      expect(logged.isError).toBe(false);
      return logged.structuredContent;
    };
    const read = async (identifier: string) =>
      (await (
        await fetch(`http://127.0.0.1:${bound}/api/v1/decisions/${identifier}`, {
          headers: { Authorization: `Bearer ${owner}` },
        })
      ).json()) as Record<string, unknown>;

    const card = await propose("Pick the transport from the card");
    // Requested changes belong to a design or document approval, never to a choice of options.
    const misplaced = await tool<{ status: number; detail: string }>("subspace_answer_decision", {
      decisionId: card.identifier,
      version: card.version,
      status: "accepted",
      selectedOptionId: "streams",
      revisionNotes: "Use Redis.",
    });
    expect(misplaced.isError).toBe(true);
    expect(misplaced.structuredContent).toMatchObject({
      status: 400,
      detail: "Revision notes belong to an approval changes request.",
    });
    const fromCard = await tool<Envelope>("subspace_answer_decision", {
      decisionId: card.identifier,
      version: card.version,
      status: "accepted",
      selectedOptionId: "streams",
    });
    expect(fromCard.isError).toBe(false);
    expect(await read(card.identifier)).toMatchObject({
      status: "accepted",
      selectedOptionId: "streams",
      answerProvenance: { channel: "mcpApp", agentModel: null },
    });

    const asked = await propose("Pick the transport through the agent");
    const fromAgent = await tool("subspace_set_decision_status", {
      decisionId: asked.identifier,
      version: asked.version,
      status: "accepted",
      selectedOptionId: "listen",
      onBehalf: {
        agentModel: "Claude Opus 5.5",
        evidenceKind: "agentConversation",
        evidenceExcerpt: "Accept the recommendation for me.",
      },
    });
    expect(fromAgent.isError).toBe(false);
    expect(await read(asked.identifier)).toMatchObject({
      status: "accepted",
      selectedOptionId: "listen",
      answerProvenance: {
        channel: "mcpAgent",
        agentModel: "Claude Opus 5.5",
        evidenceKind: "agentConversation",
        evidenceExcerpt: "Accept the recommendation for me.",
      },
    });
  });

  test("general reads leave out the person's words, which the recording officer can read", async () => {
    const issue = await tool<{ id: string }>("subspace_create_issue", {
      project: "EXA",
      title: "Choose the cache store",
      summary: "Pick where the outbound queue lives.",
      ownerId,
    });
    expect(issue.isError).toBe(false);
    const logged = await tool<{ identifier: string; version: number; assigneeId: string }>(
      "subspace_log_decision",
      {
        project: "EXA",
        title: "Keep the queue in SQLite",
        decidedOn: "2026-12-10",
        decision: "Store the outbound queue in SQLite.",
        status: "proposed",
        issueIds: [issue.structuredContent.id],
      },
      { token: captain, session: null },
    );
    expect(logged.isError).toBe(false);
    const { identifier, version } = logged.structuredContent;
    expect(logged.structuredContent.assigneeId).toBe(ownerId);

    const words = "Keep it in SQLite, it keeps the install simple.";
    const reference = "Local session about the cache";
    const answered = await tool<Record<string, unknown>>("subspace_set_decision_status", {
      decisionId: identifier,
      version,
      status: "accepted",
      answerNotes: words,
      onBehalf: {
        agentModel: "Claude Opus 5.5",
        evidenceKind: "agentConversation",
        evidenceReference: reference,
        evidenceExcerpt: words,
      },
    });
    expect(answered.isError).toBe(false);
    // What MCP's general reads return of how it was answered: not the evidence quoting the person.
    const visible = {
      channel: "mcpAgent",
      agentModel: "Claude Opus 5.5",
      evidenceKind: "agentConversation",
    };
    const shown = await tool<Envelope>("subspace_show", {
      view: "decision",
      decisionId: identifier,
    });
    const listed = await tool<Envelope>("subspace_show", {
      view: "decisions",
      filters: { project: "EXA", q: "Keep the queue" },
    });
    const read = await tool<Record<string, unknown>>("subspace_get_decision", {
      decisionId: identifier,
    });
    const page = await tool<{ items: Record<string, unknown>[] }>("subspace_list_decisions", {
      filters: { project: "EXA", q: "Keep the queue" },
    });
    for (const decision of [
      answered.structuredContent,
      shown.structuredContent.result,
      listed.structuredContent.result.items?.[0],
      read.structuredContent,
      page.structuredContent.items[0],
    ]) {
      expect(decision).toMatchObject({ identifier, status: "accepted" });
      expect(decision).not.toHaveProperty("answerNotes");
      expect(decision?.answerProvenance).toEqual(visible);
    }
    for (const result of [answered, shown, listed, read, page])
      expect(result.content[0]!.text).not.toContain("install simple");

    // The REST read keeps the whole record for those who may read the comment.
    const detail = await fetch(`http://127.0.0.1:${bound}/api/v1/decisions/${identifier}`, {
      headers: { Authorization: `Bearer ${owner}` },
    });
    const full = { ...visible, evidenceReference: reference, evidenceExcerpt: words };
    expect(await detail.json()).toMatchObject({ answerNotes: words, answerProvenance: full });
    // Over REST, a fleet agent that may not read the comment reads none of the evidence quoting
    // it either, in the decision or in its revisions.
    const rest = async <T>(path: string) => {
      const response = await fetch(`http://127.0.0.1:${bound}/api/v1${path}`, {
        headers: { Authorization: `Bearer ${bystander}` },
      });
      expect(response.status).toBe(200);
      return (await response.json()) as T;
    };
    const hidden = { ...visible, evidenceReference: null, evidenceExcerpt: null };
    const decisionPath = `/decisions/${identifier}`;
    expect(await rest(decisionPath)).toMatchObject({
      answerNotes: null,
      answerProvenance: hidden,
    });
    const revisions = await rest<{ items: { id: string; changedFields: string[] }[] }>(
      `${decisionPath}/revisions`,
    );
    const answer = revisions.items.find(({ changedFields }) =>
      changedFields.includes("answerNotes"),
    );
    expect(await rest(`${decisionPath}/revisions/${answer!.id}`)).toMatchObject({
      snapshot: { answerNotes: null, answerProvenance: hidden },
    });
    const response = await tool(
      "subspace_get_recorded_decision_response",
      { decisionId: identifier },
      { token: captain, session: null },
    );
    expect(response.structuredContent).toEqual({
      identifier,
      status: "accepted",
      selectedOptionId: null,
      customAnswer: null,
      answerNotes: words,
      answerProvenance: full,
    });
    const notRecorder = await tool<{ status: number }>("subspace_get_recorded_decision_response", {
      decisionId: identifier,
    });
    expect(notRecorder.structuredContent.status).toBe(404);
  });

  test("an answer needs the decision's version and short notes in their own fields", async () => {
    const long = "x".repeat(notesLimit + 1);
    for (const args of [
      { decisionId: "D-00001-EXA", status: "accepted" },
      { decisionId: "D-00001-EXA", version: 1, status: "withdrawn" },
      { decisionId: "D-00001-EXA", version: 1, status: "rejected", answerNotes: long },
      { decisionId: "D-00001-EXA", version: 1, status: "rejected", revisionNotes: long },
      { decisionId: "D-00001-EXA", version: 1, status: "rejected", notes: "Not now." },
      { decisionId: "D-00001-EXA", version: 1, status: "accepted", approvalRuleVersion: "any" },
    ]) {
      const refused = await tool<{ status: number }>("subspace_answer_decision", args);
      expect([args, refused.structuredContent.status]).toEqual([args, 400]);
    }
  });
});
