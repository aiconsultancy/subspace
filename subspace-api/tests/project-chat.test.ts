import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { agentApi } from "../src/api";
import { projectChatRelayConfig } from "../src/project-chat-relay";
import {
  entraTenant,
  isolatedDatabase,
  signedInPerson,
  startApi,
  testDatabase,
} from "./entra-stack";
import { isolatedSqliteDatabase } from "./local-sqlite";

const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const secret = crypto.randomUUID();
const binding = {
  appId: "example-app",
  tenantId: "example-team",
  conversationId: "D123",
  conversationKind: "im",
  generation: crypto.randomUUID(),
};
const routeId = crypto.randomUUID();
const path = `/api/v1/integrations/project-chat/routes/${routeId}/operations/authorise`;
const group = {
  conversationId: "group-1",
  conversationKind: "groupChat",
  routeId: crypto.randomUUID(),
};
const preflight = { ...group, conversationId: "group-2", routeId: crypto.randomUUID() };
const operation = (purpose: string, id = group.routeId) =>
  `/api/v1/integrations/project-chat/routes/${id}/operations/${purpose}`;
const shared = (purpose: string, overrides: object = {}) =>
  envelope({ ...group, purpose, action: purpose, ...overrides });
const config = {
  secret,
  publicKey: publicKey.export({ format: "pem", type: "spki" }),
  organisationId: crypto.randomUUID(),
};
const route = {
  ...binding,
  id: routeId,
  projectId: crypto.randomUUID(),
  people: { U123: crypto.randomUUID() },
  adviceTopic: "design",
};
function envelope(overrides: object = {}) {
  const bytes = Buffer.from(
    JSON.stringify({
      audience: "subspace:project-chat:v1",
      purpose: "authorise",
      routeId,
      ...binding,
      actorId: "U123",
      requestId: crypto.randomUUID(),
      observedAt: Math.floor(Date.now() / 1000),
      sourceAt: Date.now(),
      action: "enquiry",
      input: null,
      ...overrides,
    }),
  );
  return {
    payload: bytes.toString("base64"),
    signature: sign("sha256", bytes, { key: privateKey, dsaEncoding: "ieee-p1363" }).toString(
      "base64",
    ),
  };
}

test("the relay requires unique routes and a public key and stays off the agent listener", () => {
  expect(projectChatRelayConfig(undefined, "provisioned")).toBeNull();
  for (const overrides of [
    { routes: [{ ...route, sharedReads: true }] },
    { routes: [route, route] },
    { routes: [route, { ...route, id: crypto.randomUUID() }] },
    { secret: "short" },
    { publicKey: "wrong" },
  ]) {
    expect(() =>
      projectChatRelayConfig(
        JSON.stringify({ ...config, routes: [route], ...overrides }),
        "provisioned",
      ),
    ).toThrow("PROJECT_CHAT_RELAY");
  }
  expect(Object.keys(agentApi.groups)).not.toContain("chatTopics");
  expect(Object.keys(agentApi.groups)).not.toContain("projectChat");
});

type Person = Awaited<ReturnType<typeof signedInPerson>>;
for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !testDatabase)(`project chat on ${engine}`, () => {
    let api: Awaited<ReturnType<typeof startApi>>;
    let close: (() => Promise<void>) | undefined;
    let admin: Person, viewer: Person, writer: Person, waiting: Person;
    let projectId: string;
    let execute: (sql: string) => Promise<void>;
    const topicsPath = (person: Pick<Person, "id">) =>
      `/api/v1/projects/${projectId}/chat-topics/${person.id}`;
    async function call(
      status: number,
      url: string,
      token = admin.token,
      method = "GET",
      body?: unknown,
    ) {
      const res = await api.call(url, token, method, body);
      const value = await res.json();
      expect(res.status, JSON.stringify(value).slice(0, 240)).toBe(status);
      return value;
    }
    beforeAll(async () => {
      const tenant = await entraTenant();
      const fixture =
        engine === "postgres"
          ? await isolatedDatabase("project_chat")
          : await isolatedSqliteDatabase();
      close = fixture.drop;
      const url = "url" in fixture ? fixture.url : undefined;
      const env = {
        ...tenant.env,
        ENTRA_ADMIN_ROLE: "Example.Admin",
        ...("path" in fixture
          ? { DATABASE_BACKEND: "sqlite", SQLITE_DATABASE_PATH: fixture.path }
          : {}),
      };
      api = await startApi(url, env, tenant.fetchRemote);
      admin = await signedInPerson(tenant, api, "Alex", ["Example.Admin"]);
      viewer = await signedInPerson(tenant, api, "Sam");
      writer = await signedInPerson(tenant, api, "Morgan");
      waiting = await signedInPerson(tenant, api, "River");
      const query = "select id from organisations";
      let organisationId: string;
      if ("client" in fixture) {
        organisationId = (await fixture.client.query(query)).rows[0].id;
        execute = async (sql) => {
          await fixture.client.query(sql);
        };
      } else {
        using db = new Database(fixture.path);
        organisationId = (db.query(query).get() as { id: string }).id;
        execute = async (sql) => {
          using connection = new Database(fixture.path);
          connection.run(sql);
        };
      }
      await execute("update organisations set initiative_access_mode='scoped'");
      const { id: initiativeId } = await call(201, "/api/v1/initiatives", admin.token, "POST", {
        name: "Launch",
        ownerId: admin.id,
      });
      projectId = (
        await call(201, "/api/v1/projects", admin.token, "POST", {
          name: "Navigation",
          key: "NAV",
          initiativeId,
        })
      ).id;
      await call(
        200,
        `/api/v1/initiatives/${initiativeId}/members/${writer.id}`,
        admin.token,
        "PUT",
        { version: 1, role: "contributor" },
      );
      await call(200, `/api/v1/projects/${projectId}/members/${viewer.id}`, admin.token, "PUT", {
        version: 1,
        role: "viewer",
      });
      await call(404, path, secret, "POST", envelope());
      await call(404, operation("conversation"), secret, "POST", shared("conversation"));
      await api.close();
      const people = { U123: viewer.id, U456: writer.id, U789: waiting.id };
      api = await startApi(
        url,
        {
          ...env,
          PROJECT_CHAT_RELAY: JSON.stringify({
            ...config,
            organisationId,
            routes: [
              { ...route, projectId, people },
              ...[group, preflight].map(({ routeId: id, ...settings }) => ({
                ...binding,
                ...settings,
                id,
                projectId,
                people,
                ...(id === group.routeId && { sharedReads: true }),
              })),
            ],
          }),
        },
        tenant.fetchRemote,
      );
    }, 30000);
    afterAll(async () => {
      await api?.close();
      await close?.();
    });

    test("requires both credentials and binds every claim to the configured route and current event", async () => {
      await call(401, path, admin.token, "POST", envelope());
      await call(403, path, secret, "POST", { ...envelope(), signature: envelope().signature });
      for (const override of [
        { purpose: "apply" },
        { audience: "elsewhere" },
        { generation: crypto.randomUUID() },
        { routeId: crypto.randomUUID() },
        { actorId: "UNKNOWN" },
        { tenantId: "other" },
        { appId: "other" },
        { conversationKind: "personal" },
        { conversationId: "other" },
        { sourceAt: Date.now() - 400000 },
        { observedAt: 0 },
        { action: "approve" },
        { userId: writer.id },
        { action: "advice", input: { topic: "other" } },
      ])
        expect(
          (await api.call(path, secret, "POST", envelope(override))).status,
          JSON.stringify(override),
        ).toBe(403);
    });

    test("accepts only signed shared reads for the specific enabled route and purpose", async () => {
      const read = operation("conversation");
      await call(401, read, admin.token, "POST", shared("conversation"));
      await call(403, read, secret, "POST", {
        ...shared("conversation"),
        signature: shared("conversation").signature,
      });
      for (const override of [
        { action: "check" },
        { purpose: "check" },
        { input: { topic: "design" } },
        { action: "order" },
        { admissionId: crypto.randomUUID() },
        { actorId: "U789" },
        { actorId: "UNKNOWN" },
        { generation: crypto.randomUUID() },
        { sourceAt: Date.now() - 400000 },
        { conversationId: preflight.conversationId },
      ])
        await call(403, read, secret, "POST", shared("conversation", override));
      await call(403, read, secret, "POST", envelope(group));
      await call(403, operation("authorise"), secret, "POST", shared("conversation"));
      await call(403, operation("check"), secret, "POST", shared("conversation"));
      await call(
        403,
        operation("check", routeId),
        secret,
        "POST",
        envelope({ purpose: "check", action: "check" }),
      );
      await call(
        403,
        operation("conversation", preflight.routeId),
        secret,
        "POST",
        shared("conversation", preflight),
      );
      await call(
        200,
        operation("authorise", preflight.routeId),
        secret,
        "POST",
        envelope(preflight),
      );
      expect(await call(200, operation("check"), secret, "POST", shared("check"))).toEqual({
        outcome: "available",
      });
    });

    test("returns only current project counts and a bounded update under the sender's live authority", async () => {
      const snapshot = shared("conversation");
      const read = (proof = snapshot) =>
        call(200, operation("conversation"), secret, "POST", proof);
      const issues = [{ state: "Backlog", count: 1 }];
      expect(await read()).toEqual({
        outcome: "conversation",
        canWrite: false,
        status: { project: "Navigation", issues, update: null },
      });
      const states = await call(200, "/api/v1/projects/NAV/workflow-states");
      const stateId = states.items.find((state: { type: string }) => state.type === "started").id;
      for (const title of ["First", "Second", "Archived"]) {
        const issue = await call(201, "/api/v1/issues", admin.token, "POST", {
          projectId,
          stateId,
          title,
          summary: "Not shared",
        });
        if (title === "Archived")
          await call(200, `/api/v1/issues/${issue.id}/archive`, admin.token, "POST", {
            version: issue.version,
          });
      }
      const other = await call(201, "/api/v1/projects", admin.token, "POST", {
        name: "Other",
        key: "OTH",
      });
      await call(201, `/api/v1/projects/${projectId}/updates`, admin.token, "POST", {
        body: "Previous",
        health: "onTrack",
      });
      const previous = engine === "sqlite" ? "0" : "'2000-01-01'";
      await execute(
        `update project_updates set created_at = ${previous} where project_id = '${projectId}'`,
      );
      for (const [id, body] of [
        [projectId, "a".repeat(1001)],
        [other.id, "Unrelated"],
      ])
        await call(201, `/api/v1/projects/${id}/updates`, admin.token, "POST", {
          body,
          health: "onTrack",
        });
      const status = {
        project: "Navigation",
        issues: [...issues, { state: "In progress", count: 2 }],
        update: "a".repeat(1000),
      };
      expect(await read()).toEqual({ outcome: "conversation", canWrite: false, status });
      expect(await read(shared("conversation", { actorId: "U456" }))).toEqual({
        outcome: "conversation",
        canWrite: true,
        status,
      });
    });

    test("an active agent cannot receive advice grants", async () => {
      const id = crypto.randomUUID();
      const columns = engine === "sqlite" ? ",agent_name_key" : "";
      const name = engine === "sqlite" ? ",'pilot'" : "";
      await execute(`insert into users (id, organisation_id, subject, display_name, agent_rank,
        agent_fleet, agent_model, registered_by_id${columns})
        select '${id}', organisation_id, 'pilot', 'Pilot', 'captain', 'north', 'example', id${name}
        from users where id = '${admin.id}'`);
      const url = topicsPath({ id });
      const { version } = await call(200, url);
      await call(400, url, admin.token, "PUT", { version, topics: ["design"] });
      expect(await call(200, url)).toEqual({ version, topics: [] });
    });

    test("reads, advice and orders have distinct requirements and every repeat checks current grants", async () => {
      const check = (status: number, claim: object) =>
        call(status, path, secret, "POST", envelope(claim));
      const advice = envelope({ action: "advice", input: { topic: "design" } });
      expect(await check(200, {})).toEqual({ project: "NAV", outcome: "allowed", canWrite: false });
      expect(await check(200, { actorId: "U456", action: "order" })).toMatchObject({
        canWrite: true,
      });
      await check(403, { action: "order" });
      await call(403, path, secret, "POST", advice);
      const url = topicsPath(viewer);
      await call(403, url, writer.token);
      await call(403, url, writer.token, "PUT", { version: 2, topics: ["design"] });
      await call(400, url, admin.token, "PUT", { version: 2, topics: ["Bad Topic"] });
      await call(400, url, admin.token, "PUT", {
        version: 2,
        topics: ["design"],
        role: "contributor",
      });
      await call(400, topicsPath({ ...viewer, id: crypto.randomUUID() }), admin.token, "PUT", {
        version: 2,
        topics: ["design"],
      });
      const { version } = await call(200, url);
      const grants = await call(200, url, admin.token, "PUT", {
        version,
        topics: ["design", "design"],
      });
      expect(grants).toEqual({ version: version + 1, topics: ["design"] });
      expect(await call(200, url, admin.token, "PUT", grants)).toEqual(grants);
      expect(await call(409, url, admin.token, "PUT", { version, topics: [] })).toMatchObject({
        currentVersion: grants.version,
      });
      expect(await call(200, path, secret, "POST", advice)).toMatchObject({ canWrite: false });
      await check(403, { action: "order" });
      await call(200, url, admin.token, "PUT", { version: grants.version, topics: [] });
      await call(403, path, secret, "POST", advice);
      const read = await call(200, topicsPath(waiting));
      await call(200, topicsPath(waiting), admin.token, "PUT", {
        version: read.version,
        topics: ["design"],
      });
      await check(403, { actorId: "U789", action: "advice", input: { topic: "design" } });
      await check(403, { actorId: "U789" });
    });
    test("project access and active accounts are checked again after revocation", async () => {
      const { version } = await call(200, topicsPath(viewer));
      const snapshot = shared("conversation");
      await call(200, operation("conversation"), secret, "POST", snapshot);
      const removed = await call(
        200,
        `/api/v1/projects/${projectId}/members/${viewer.id}?version=${version}`,
        admin.token,
        "DELETE",
      );
      expect(removed.member).toBeNull();
      await call(403, operation("conversation"), secret, "POST", snapshot);
      await call(403, operation("check"), secret, "POST", shared("check"));
      await call(403, path, secret, "POST", envelope());
      const order = envelope({ actorId: "U456", action: "order" });
      await execute("update initiatives set archived=true");
      await call(409, path, secret, "POST", order);
      await call(403, path, secret, "POST", envelope());
      await execute("update initiatives set archived=false");
      await call(200, path, secret, "POST", order);
      await execute(`update users set active=false where id='${writer.id}'`);
      await call(403, path, secret, "POST", order);
    });
  });
}
