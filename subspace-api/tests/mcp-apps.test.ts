import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { mintDevToken } from "../src/auth";
import { config, mcpApps } from "../src/config";
import { type DecisionChoices } from "../src/decision-choices";
import { openSqlite } from "../src/db/sqlite";
import { organisations, users } from "../src/db/sqlite-schema";
import {
  decisionText,
  issueListText,
  issueText,
  loadViews,
  viewAnswer,
  viewMimeType,
} from "../src/mcp-apps";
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

describe("answers from the view", () => {
  const approval: typeof DecisionChoices.Type = {
    recommendedOptionId: "approve-design",
    options: [
      { id: "approve-design", label: "Approve" },
      { id: "request-changes", label: "Request changes" },
    ],
    designApproval: {
      issueId: "00000000-0000-4000-8000-000000000001",
      documentId: "00000000-0000-4000-8000-000000000002",
      documentRevision: 1,
    },
  };
  const options: typeof DecisionChoices.Type = {
    recommendedOptionId: "pilot",
    options: [
      { id: "pilot", label: "Pilot" },
      { id: "request-changes", label: "An option that shares the ID" },
    ],
  };
  const base = { decisionId: "D-00001-EXA", version: 3 } as const;

  test("send notes as the requested changes of a design or document", () => {
    expect(
      viewAnswer(approval, {
        ...base,
        status: "rejected",
        selectedOptionId: "request-changes",
        notes: "Tighten the spacing.",
      }),
    ).toEqual({
      status: "rejected",
      version: 3,
      selectedOptionId: "request-changes",
      revisionNotes: "Tighten the spacing.",
    });
    const documentApproval = {
      ...approval,
      designApproval: undefined,
      documentApproval: approval.designApproval,
    };
    expect(
      viewAnswer(documentApproval, {
        ...base,
        status: "rejected",
        selectedOptionId: "request-changes",
        notes: "Cite the source.",
      }),
    ).toMatchObject({ revisionNotes: "Cite the source." });
  });

  test("send notes as the answer comment otherwise", () => {
    expect(
      viewAnswer(approval, {
        ...base,
        status: "accepted",
        selectedOptionId: "approve-design",
        notes: "Thanks.",
      }),
    ).toEqual({
      status: "accepted",
      version: 3,
      selectedOptionId: "approve-design",
      answerNotes: "Thanks.",
    });
    expect(
      viewAnswer(options, {
        ...base,
        status: "accepted",
        selectedOptionId: "request-changes",
        notes: "Go.",
      }),
    ).toMatchObject({ answerNotes: "Go." });
    expect(viewAnswer(null, { ...base, status: "rejected", notes: "Not now." })).toEqual({
      status: "rejected",
      version: 3,
      answerNotes: "Not now.",
    });
  });

  test("send no field the person left out", () => {
    expect(viewAnswer(null, { ...base, status: "accepted" })).toEqual({
      status: "accepted",
      version: 3,
    });
  });
});

describe("text summaries", () => {
  const person = { displayName: "Orion" };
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
      "NAV-12 · Retry IRC reconnects · In progress · High · Orion\nReconnect with backoff.",
    );
    expect(issueText({ ...issue, summary: null, assignee: null, priority: 0 }, web)).toBe(
      `NAV-12 · Retry IRC reconnects · In progress · No priority · Unassigned\n${web}/issues/NAV-12`,
    );
  });

  test("list issues with linked identifiers and the next cursor", () => {
    expect(issueListText("Your queue", { items: [issue], nextCursor: "next" }, web)).toBe(
      `Your queue:\n- [NAV-12](${web}/issues/NAV-12) · Retry IRC reconnects · In progress · High · Orion\nMore: cursor next`,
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
        "D-00042-EXA · Choose a retry policy · Proposed · Assigned to Orion",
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
      "D-00042-EXA · Choose a retry policy · Accepted · Assigned to Orion\nSelected: Exponential backoff",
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
  expect(mcpTools.subspace_answer_decision.inputSchema).toMatchObject({
    required: expect.arrayContaining(["decisionId", "version", "status"]),
    properties: { notes: { maxLength: 2000 } },
  });
});

// The whole path over MCP, on a SQLite API with the view built and the web app configured.
describe("MCP Apps over the API", () => {
  const organisationId = crypto.randomUUID();
  const ownerId = crypto.randomUUID();
  const elsewhereId = crypto.randomUUID();
  const outsiderId = crypto.randomUUID();
  const externalId = "mcp-apps";
  const signingKey = crypto.getRandomValues(new Uint8Array(32));
  let fixture: Awaited<ReturnType<typeof isolatedSqliteDatabase>>;
  let scope: Scope.Closeable;
  let bound: number;
  let owner: string;
  let outsider: string;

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
    outsider = await mintDevToken(signingKey, "outsider@example.com", "mcp-apps-elsewhere");
    const project = await fetch(`http://127.0.0.1:${bound}/api/v1/projects`, {
      method: "POST",
      headers: { Authorization: `Bearer ${owner}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Example project", key: "EXA" }),
    });
    expect(project.status).toBe(201);
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  });

  type Rpc = {
    result?: Record<string, unknown>;
    error?: { code: number; message: string; data?: unknown };
  };
  async function rpc(method: string, params: Record<string, unknown> = {}, token = owner) {
    const response = await fetch(`http://127.0.0.1:${bound}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    expect(response.status).toBe(200);
    return (await response.json()) as Rpc;
  }
  type ToolResult<T> = {
    content: { type: string; text: string }[];
    structuredContent: T;
    isError: boolean;
  };
  const tool = async <T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
    token = owner,
  ) => (await rpc("tools/call", { name, arguments: args }, token)).result as ToolResult<T>;
  type Envelope = {
    schemaVersion: number;
    view: string;
    query: Record<string, unknown>;
    result: Record<string, unknown> & { items?: Record<string, unknown>[] };
    viewer: { id: string; kind: string };
    links: { web: string | null };
  };

  test("initialize advertises tools, resources and the view extension", async () => {
    const init = await rpc("initialize", { protocolVersion: "2025-11-25" });
    expect(init.result?.capabilities).toEqual({
      tools: {},
      resources: {},
      extensions: { "io.modelcontextprotocol/ui": {} },
    });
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
    });
    const read = await tool("subspace_get_issue", { issue: identifier });
    expect(shown.structuredContent.result).toEqual(read.structuredContent);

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
      outsider,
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

    const answered = await tool<Envelope>("subspace_answer_decision", {
      decisionId: identifier,
      version,
      status: "accepted",
      notes: "Agreed.",
    });
    expect(answered.isError).toBe(false);
    expect(answered.structuredContent).toEqual({
      schemaVersion: 1,
      view: "decision",
      query: { view: "decision", decisionId: identifier },
      result: expect.objectContaining({ identifier, status: "accepted", version: version + 1 }),
      viewer: { id: ownerId, kind: "human" },
      links: { web },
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

  test("an answer needs the decision's version and short notes", async () => {
    for (const args of [
      { decisionId: "D-00001-EXA", status: "accepted" },
      { decisionId: "D-00001-EXA", version: 1, status: "withdrawn" },
      { decisionId: "D-00001-EXA", version: 1, status: "rejected", notes: "x".repeat(2001) },
    ]) {
      const refused = await tool<{ status: number }>("subspace_answer_decision", args);
      expect([args, refused.structuredContent.status]).toEqual([args, 400]);
    }
  });
});
