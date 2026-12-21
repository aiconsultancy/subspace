import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { dirname, join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { server } from "../src/api";
import { config } from "../src/config";
import { sqliteRuntimeLayer } from "../src/db/sqlite-runtime";
import { bootstrapOwner, deviceChoice } from "../src/pairing-owner";
import { serviceRouteAllowed, serviceRouteRefusal } from "../src/service-identity";
import { storage } from "../src/storage";
import { agentKey, agentToken, deviceToken, type AgentKey } from "./certificates";
import { entraTenant, isolatedDatabase, startApi, testDatabase } from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const audience = "https://api.example.com";

describe("service identity routes", () => {
  test("only searching, reading and creating decisions and their comments are allowed", () => {
    const id = "D-00127-SUB";
    for (const [method, path] of [
      ["GET", "/api/v1/decisions"],
      ["GET", "/api/v1/decisions?project=x&tag=engineer-abc"],
      ["POST", "/api/v1/decisions"],
      ["GET", `/api/v1/decisions/${id}`],
      ["GET", `/api/v1/decisions/${id}/comments`],
      ["POST", `/api/v1/decisions/${id}/comments`],
      ["GET", `/api/v1/decisions/${id}/comments/c1`],
      ["GET", `/api/v1/decisions/${id}/comments/c1/replies`],
    ] as const)
      expect([method, path, serviceRouteAllowed(method, path)]).toEqual([method, path, true]);
    for (const [method, path] of [
      ["GET", "/api/v1/decisions/counts"],
      ["PUT", `/api/v1/decisions/${id}`],
      ["PUT", `/api/v1/decisions/${id}/status`],
      ["PUT", `/api/v1/decisions/${id}/answer`],
      ["GET", `/api/v1/decisions/${id}/revisions`],
      ["PUT", `/api/v1/decisions/${id}/comments/c1`],
      ["POST", `/api/v1/decisions/${id}/comments/c1/delete`],
      ["GET", "/api/v1/issues"],
      ["POST", "/api/v1/issues/SUB-1/comments"],
      ["GET", "/api/v1/fleets"],
      ["GET", "/api/v1/fleets/alpha/ships"],
      ["POST", "/api/v1/agents/enrol"],
      ["POST", "/api/v1/service-identities"],
      ["GET", "/api/v1/agents"],
      ["GET", "/api/v1/me"],
      ["POST", "/mcp"],
      ["GET", "/decisions"],
    ] as const)
      expect([method, path, serviceRouteAllowed(method, path)]).toEqual([method, path, false]);
  });
});

describe.skipIf(!testDatabase)("service identities over HTTP", () => {
  let database: Awaited<ReturnType<typeof isolatedDatabase>>;
  let tenant: Awaited<ReturnType<typeof entraTenant>>;
  let api: Awaited<ReturnType<typeof startApi>>;
  let admin: string;
  let adminId: string;
  let member: string;
  let own: string;
  let other: string;
  let otherDecision: string;
  const adminRole = "Subspace.Admin";

  beforeAll(async () => {
    database = await isolatedDatabase("service_identity");
    tenant = await entraTenant();
    api = await startApi(
      database.url,
      {
        ...tenant.env,
        NODE_ENV: "production",
        ENTRA_ADMIN_ROLE: adminRole,
        AGENT_TOKEN_AUDIENCE: audience,
      },
      tenant.fetchRemote,
    );
    admin = await tenant.sign(crypto.randomUUID(), {
      given_name: "Kerensa",
      family_name: "Doble",
      roles: [adminRole],
    });
    member = await tenant.sign(crypto.randomUUID(), { given_name: "Morwen" });
    const me = await api.call("/api/v1/me", admin);
    expect(me.status).toBe(200);
    adminId = ((await me.json()) as { userId: string }).userId;
    expect((await api.call("/api/v1/me", member)).status).toBe(200);
    const fleet = await api.call("/api/v1/fleets", admin, "POST", {
      name: "Fleet alpha",
      slug: "alpha",
      ircHost: "irc.example.com",
      ircPort: 6697,
      ircTls: true,
    });
    expect(fleet.status).toBe(201);
    const project = async (key: string) => {
      const response = await api.call("/api/v1/projects", admin, "POST", { key, name: key });
      expect(response.status).toBe(201);
      return ((await response.json()) as { id: string }).id;
    };
    own = await project("UPD");
    other = await project("OTH");
    const decision = await api.call("/api/v1/decisions", admin, "POST", {
      projectId: other,
      title: "Another project's question",
      decidedOn: "2026-12-21",
      decision: "Not the Engineer's to see.",
    });
    expect(decision.status).toBe(201);
    otherDecision = ((await decision.json()) as { id: string }).id;
  });
  afterAll(async () => {
    await api?.close();
    await database?.drop();
  });

  const enrol = (token: string, key: AgentKey, extra: Record<string, unknown> = {}) =>
    api.call("/api/v1/service-identities", token, "POST", {
      name: "Engineer",
      model: "example-model",
      fleet: "alpha",
      projectId: own,
      certificate: key.certificate,
      ...extra,
    });
  const as = async (key: AgentKey) => agentToken(key, audience);

  test("only an administrator enrols a service identity, in a known fleet and project", async () => {
    const key = agentKey();
    expect((await enrol(member, key)).status).toBe(403);
    expect((await enrol(admin, key, { projectId: crypto.randomUUID() })).status).toBe(404);
    expect((await enrol(admin, key, { fleet: "nowhere" })).status).toBe(404);
    expect((await enrol(admin, key, { rank: "captain" })).status).toBe(400);
  });

  test("a service identity uses its project's decisions and nothing else", async () => {
    const key = agentKey();
    const enrolled = await enrol(admin, key);
    expect(enrolled.status).toBe(201);
    const identity = (await enrolled.json()) as {
      agentId: string;
      credentialId: string;
      fingerprint: string;
      projectId: string;
    };
    expect(identity).toMatchObject({
      fingerprint: key.fingerprint,
      projectId: own,
      assigneeId: adminId,
    });

    const agent = await (await api.call(`/api/v1/agents/${identity.agentId}`, admin)).json();
    expect(agent).toMatchObject({ rank: "crew", fleet: "alpha", ship: null, ircNick: null });
    const credentials = await (
      await api.call(`/api/v1/agents/${identity.agentId}/credentials`, admin)
    ).json();
    expect(credentials.items.map((item: { scopes: string[] }) => item.scopes)).toEqual([["api"]]);

    // Create, search and read in its own project, with the administrator as assignee.
    const created = await api.call("/api/v1/decisions", await as(key), "POST", {
      projectId: own,
      title: "Update the fleet to the next release?",
      decidedOn: "2026-12-21",
      decision: "Choose how to update.",
      tags: ["engineer-0123456789abcdef01234567"],
      status: "proposed",
      assigneeId: adminId,
      madeByType: "agent",
      madeByAgentName: "Engineer",
      madeByAgentRank: "crew",
      madeByAgentModel: "example-model",
      choices: {
        recommendedOptionId: "update",
        options: [
          { id: "update", label: "Update now" },
          { id: "defer", label: "Defer" },
        ],
      },
    });
    expect([created.status, created.status === 201 ? "" : await created.text()]).toEqual([201, ""]);
    const decision = (await created.json()) as {
      id: string;
      projectId: string;
      assigneeId: string;
    };
    expect(decision).toMatchObject({ projectId: own, assigneeId: adminId });

    const search = await api.call(
      `/api/v1/decisions?project=${own}&tag=engineer-0123456789abcdef01234567`,
      await as(key),
    );
    expect(search.status).toBe(200);
    expect((await search.json()).items.map((item: { id: string }) => item.id)).toEqual([
      decision.id,
    ]);
    const unnamed = await api.call("/api/v1/decisions", await as(key));
    expect(unnamed.status).toBe(200);
    expect(
      (await unnamed.json()).items.map((item: { projectId: string }) => item.projectId),
    ).toEqual([own]);
    expect((await api.call(`/api/v1/decisions/${decision.id}`, await as(key))).status).toBe(200);

    // Comments on its own project's decisions.
    const comment = await api.call(
      `/api/v1/decisions/${decision.id}/comments`,
      await as(key),
      "POST",
      { body: "The pair test passed on both options." },
    );
    expect(comment.status).toBe(201);
    const comments = await api.call(`/api/v1/decisions/${decision.id}/comments`, await as(key));
    expect(comments.status).toBe(200);
    expect((await comments.json()).items).toHaveLength(1);

    // Without an assignee, a proposal goes to the configured one; no one else may be named.
    const unassigned = await api.call("/api/v1/decisions", await as(key), "POST", {
      projectId: own,
      title: "A second question",
      decidedOn: "2026-12-21",
      decision: "Assigned by default.",
    });
    expect(unassigned.status).toBe(201);
    expect(await unassigned.json()).toMatchObject({ assigneeId: adminId });
    const misassigned = await api.call("/api/v1/decisions", await as(key), "POST", {
      projectId: own,
      title: "A third question",
      decidedOn: "2026-12-21",
      decision: "Refused.",
      assigneeId: identity.agentId,
    });
    expect(misassigned.status).toBe(400);

    // Another project is refused or hidden.
    const elsewhere = await api.call("/api/v1/decisions", await as(key), "POST", {
      projectId: other,
      title: "Out of scope",
      decidedOn: "2026-12-21",
      decision: "Refused.",
    });
    expect(elsewhere.status).toBe(403);
    expect((await api.call(`/api/v1/decisions?project=${other}`, await as(key))).status).toBe(403);
    expect((await api.call(`/api/v1/decisions/${otherDecision}`, await as(key))).status).toBe(404);
    expect(
      (await api.call(`/api/v1/decisions/${otherDecision}/comments`, await as(key))).status,
    ).toBe(404);
    expect(
      (
        await api.call(`/api/v1/decisions/${otherDecision}/comments`, await as(key), "POST", {
          body: "Refused.",
        })
      ).status,
    ).toBe(404);

    // Every other route is refused before its handler runs.
    for (const [path, method, body] of [
      ["/api/v1/me", "GET"],
      ["/api/v1/issues", "GET"],
      ["/api/v1/fleets", "GET"],
      ["/api/v1/agents", "GET"],
      ["/api/v1/decisions/counts", "GET"],
      [`/api/v1/decisions/${decision.id}/status`, "PUT", { status: "accepted" }],
      [`/api/v1/decisions/${decision.id}/revisions`, "GET"],
      ["/api/v1/fleets/alpha/enrolment-tokens", "POST", {}],
      ["/api/v1/service-identities", "POST", {}],
    ] as const) {
      const response = await api.call(path, await as(key), method, body);
      expect([path, response.status]).toEqual([path, 403]);
      expect((await response.json()).detail).toBe(serviceRouteRefusal);
    }

    // Its credentials have the scope api only.
    const irc = await api.call(`/api/v1/agents/${identity.agentId}/credentials`, admin, "POST", {
      certificate: agentKey().certificate,
      scopes: ["api", "irc"],
    });
    expect(irc.status).toBe(409);
  });

  test("revoking its credential or deactivating it ends its access", async () => {
    const revokedKey = agentKey();
    const revoked = (await (
      await enrol(admin, revokedKey, { name: "Engineer-revoked" })
    ).json()) as { agentId: string; credentialId: string };
    expect((await api.call("/api/v1/decisions", await as(revokedKey))).status).toBe(200);
    const revoke = await api.call(
      `/api/v1/agents/${revoked.agentId}/credentials/${revoked.credentialId}`,
      admin,
      "DELETE",
    );
    expect(revoke.status).toBe(200);
    expect((await api.call("/api/v1/decisions", await as(revokedKey))).status).toBe(401);

    const deactivatedKey = agentKey("p256");
    const deactivated = (await (
      await enrol(admin, deactivatedKey, { name: "Engineer-deactivated" })
    ).json()) as { agentId: string };
    expect((await api.call("/api/v1/decisions", await as(deactivatedKey))).status).toBe(200);
    const deactivate = await api.call(
      `/api/v1/agents/${deactivated.agentId}/deactivate`,
      admin,
      "POST",
      {},
    );
    expect(deactivate.status).toBe(200);
    expect((await api.call("/api/v1/decisions", await as(deactivatedKey))).status).toBe(403);
  });
});

test("a service identity is enrolled and confined on SQLite too", async () => {
  const fixture = await isolatedSqliteDatabase();
  const scope = await Effect.runPromise(Scope.make());
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const main = probe.port!;
  probe.stop(true);
  const audience = `http://127.0.0.1:${main}`;
  const device = agentKey("p256");
  const key = agentKey();
  const request = (path: string, token?: string, body?: unknown) =>
    fetch(`${audience}/api/v1${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(2000),
    });
  try {
    const { invite, owner } = await Effect.runPromise(
      bootstrapOwner({
        externalOrganisation: "sqlite-service-identity",
        displayName: "Example owner",
        email: "owner@example.com",
        lifetime: 3600,
        devices: deviceChoice({}),
        reserved: new Set(),
      }).pipe(Effect.provide(sqliteRuntimeLayer(fixture.path))),
    );
    const settings = config({
      DATABASE_BACKEND: "sqlite",
      SQLITE_DATABASE_PATH: fixture.path,
      PORT: String(main),
      AUTH_PROVIDERS: "pairing",
      AGENT_TOKEN_AUDIENCE: audience,
    });
    await Effect.runPromise(
      Layer.buildWithScope(
        server(settings, null, {
          store: storage({ STORAGE_PATH: join(dirname(fixture.path), "blobs") }),
        }),
        scope,
      ),
    );
    const paired = await request("/pairing/redeem", undefined, {
      invite: invite.token,
      certificate: device.certificate,
    });
    expect(paired.status).toBe(201);
    const asOwner = async (path: string, body?: unknown) =>
      request(path, await deviceToken(device, audience), body);
    expect(
      (
        await asOwner("/fleets", {
          name: "Example Fleet",
          slug: "example",
          ircHost: "irc.example.com",
          ircPort: 6697,
          ircTls: true,
        })
      ).status,
    ).toBe(201);
    const projectIds: string[] = [];
    for (const projectKey of ["UPD", "OTH"]) {
      const project = await asOwner("/projects", { key: projectKey, name: projectKey });
      expect(project.status).toBe(201);
      projectIds.push(((await project.json()) as { id: string }).id);
    }
    const [own, other] = projectIds as [string, string];
    const enrolled = await asOwner("/service-identities", {
      name: "Engineer",
      model: "example-model",
      fleet: "example",
      projectId: own,
      certificate: key.certificate,
    });
    expect(enrolled.status).toBe(201);
    expect(await enrolled.json()).toMatchObject({ projectId: own, assigneeId: owner.id });

    const asService = async (path: string, body?: unknown) =>
      request(path, await agentToken(key, audience), body);
    const decision = await asService("/decisions", {
      projectId: own,
      title: "Update the fleet?",
      decidedOn: "2026-12-21",
      decision: "Choose how to update.",
    });
    expect(decision.status).toBe(201);
    expect(await decision.json()).toMatchObject({ projectId: own, assigneeId: owner.id });
    const refused = await asService("/decisions", {
      projectId: other,
      title: "Out of scope",
      decidedOn: "2026-12-21",
      decision: "Refused.",
    });
    expect(refused.status).toBe(403);
    const me = await asService("/me");
    expect(me.status).toBe(403);
    expect((await me.json()).detail).toBe(serviceRouteRefusal);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    await fixture.drop();
  }
});
