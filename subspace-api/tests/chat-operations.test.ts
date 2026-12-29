import { expect, test } from "bun:test";
import { randomUUID, sign } from "node:crypto";
import { chatLinksFixture } from "./chat-links-fixture";
import { testDatabase } from "./entra-stack";

type Fixture = Awaited<ReturnType<typeof chatLinksFixture>>;
type Route = Pick<
  Fixture["routes"][0],
  "id" | "generation" | "appId" | "tenantId" | "conversationId" | "conversationKind" | "people"
>;

function event(action: string, input: unknown = null) {
  return { action, input, requestId: randomUUID(), sourceAt: Date.now() };
}

function relay({ call, secret, privateKey }: Fixture, route: Route) {
  const { id, generation, appId, tenantId, conversationId, conversationKind, people } = route;
  return (
    status: number,
    purpose: string,
    command: ReturnType<typeof event>,
    admissionId?: string,
  ) => {
    const bytes = Buffer.from(
      JSON.stringify({
        audience: "subspace:project-chat:v1",
        purpose,
        routeId: id,
        generation,
        appId,
        tenantId,
        conversationId,
        conversationKind,
        actorId: Object.keys(people)[0],
        observedAt: Math.floor(Date.now() / 1000),
        ...command,
        admissionId,
      }),
    );
    return call(
      status,
      secret,
      `/integrations/project-chat/routes/${id}/operations/${purpose}`,
      "POST",
      {
        payload: bytes.toString("base64"),
        signature: sign("sha256", bytes, { key: privateKey, dsaEncoding: "ieee-p1363" }).toString(
          "base64",
        ),
      },
    );
  };
}

async function exercise(fixture: Fixture) {
  const { call, admin, member, adminId, userId, routes, challenge, enrol, execute } = fixture;
  const slack = relay(fixture, routes[0]);
  const teams = relay(fixture, routes[1]);
  const group = relay(fixture, fixture.group);
  const legacy = relay(fixture, fixture.legacy);
  const input = {
    title: "Plan the route",
    summary: "Choose the next port",
    description: "Compare options",
  };
  const request = event("issue-request", input);
  const order = event("order");
  await enrol();
  await legacy(403, "admit", request);
  await slack(403, "authorise", order);
  await slack(403, "admit", request);
  await group(403, "check", event("check"));
  await group(403, "conversation", event("conversation"));
  const pair = async () => {
    const proof = event("pair", { code: await challenge() });
    expect(await slack(200, "pair", proof)).toEqual({ outcome: "linked" });
    await slack(403, "pair", proof);
  };
  await pair();
  expect(await slack(200, "authorise", order)).toMatchObject({
    outcome: "allowed",
    canWrite: true,
  });
  await slack(403, "admit", event("issue-request", { ...input, projectId: randomUUID() }));
  const status = event("status");
  const snapshot = await slack(200, "admit", status);
  expect(await slack(200, "apply", status, snapshot.admissionId)).toEqual({ outcome: "applied" });
  expect(await slack(200, "deliver", status, snapshot.admissionId)).toEqual({
    outcome: "status",
    status: { project: "Navigation", issues: [{ state: "Backlog", count: 1 }], update: null },
  });

  const [first, second] = await Promise.all([
    slack(200, "admit", request),
    slack(200, "admit", request),
  ]);
  expect(first).toEqual({ outcome: "admitted", admissionId: expect.any(String) });
  expect(second).toEqual(first);
  const { admissionId } = first;
  const altered = { ...request, input: { ...input, title: "A different issue" } };
  await slack(409, "admit", altered);
  await slack(409, "apply", altered, admissionId);
  await slack(409, "apply", { ...request, sourceAt: request.sourceAt - 1 }, admissionId);
  await slack(409, "deliver", request, admissionId);
  await slack(409, "apply", request, randomUUID());
  await legacy(403, "apply", request, admissionId);
  const apply = () => slack(200, "apply", request, admissionId);
  expect(await Promise.all([apply(), apply()])).toEqual([
    { outcome: "applied" },
    { outcome: "applied" },
  ]);
  expect(await apply()).toEqual({ outcome: "applied" });
  for (let i = 0; i < 2; i++) {
    expect(await slack(200, "deliver", request, admissionId)).toEqual({
      outcome: "issue-created",
      reference: "NAV-2",
    });
  }
  expect(await slack(200, "deliver", status, snapshot.admissionId)).toMatchObject({
    status: { issues: [{ count: 2 }] },
  });

  const pending = event("issue-request", input);
  const admission = await slack(200, "admit", pending);
  await execute("update organisations set initiative_access_mode='scoped'");
  await execute("update initiative_memberships set role='viewer' where user_id=$1", userId);
  await slack(403, "apply", pending, admission.admissionId);
  await slack(403, "deliver", request, admissionId);
  expect(await slack(200, "deliver", status, snapshot.admissionId)).toMatchObject({
    outcome: "status",
  });
  await execute("update initiative_memberships set role='contributor' where user_id=$1", userId);
  await call(204, member, "/project-chat/slack/T1/links/" + userId, "DELETE");
  await slack(403, "authorise", order);
  await slack(403, "apply", pending, admission.admissionId);
  await slack(403, "deliver", request, admissionId);
  await pair();
  await slack(409, "apply", pending, admission.admissionId);

  const binding = "/project-chat/teams/bindings/" + userId;
  await call(200, admin, binding, "PUT", { enabled: true });
  expect(await group(200, "check", event("check"))).toEqual({ outcome: "available" });
  expect(await group(200, "conversation", event("conversation"))).toMatchObject({
    outcome: "conversation",
    canWrite: true,
  });
  const draft = event("draft-document", {
    title: input.title,
    summary: input.summary,
    content: "Route options",
    requestApproval: true,
  });
  await teams(403, "admit", draft);
  await execute(
    "update projects set required_human_approval_types=$1, human_approval_approvers=$2",
    JSON.stringify(["general"]),
    JSON.stringify({ general: adminId }),
  );
  const approval = await group(200, "admit", draft);
  expect(await group(200, "apply", draft, approval.admissionId)).toEqual({ outcome: "applied" });
  expect(await group(200, "deliver", draft, approval.admissionId)).toEqual({
    outcome: "draft-submitted",
    reference: "NAV-DOC-1",
  });
  await call(200, admin, binding, "PUT", { enabled: false });
  await group(403, "deliver", draft, approval.admissionId);
  await group(403, "conversation", event("conversation"));
}

for (const engine of ["sqlite", "postgres"] as const) {
  test.skipIf(engine === "postgres" && !testDatabase)(
    `chat follows the nearest active fleet assignments at setup and use on ${engine}`,
    async () => {
      const f = await chatLinksFixture(engine);
      try {
        const { admin, adminId, call, execute, fleetId, initiativeId, organisationId } = f;
        const { id: parent } = await call(201, admin, "/initiatives", "POST", {
          name: "Operations",
          ownerId: adminId,
        });
        const other = randomUUID();
        await execute(
          "insert into fleets(id,organisation_id,slug,name) values ($1,$2,'other','Other')",
          other,
          organisationId,
        );
        await execute("update initiatives set fleet_id=$1 where id=$2", fleetId, parent);
        await execute(
          "update initiatives set parent_id=$1, fleet_id=null where id=$2",
          parent,
          initiativeId,
        );
        await f.enrol();
        const { id, generation, ...input } = f.routes[0];
        const url = "/project-chat/routes/" + id;
        const change = { previousGeneration: generation, route: input };
        const rotated = await call(200, admin, url, "PUT", change);
        const slack = relay(f, rotated);
        await slack(200, "pair", event("pair", { code: await f.challenge() }));
        await slack(200, "authorise", event("enquiry"));

        // An additional fleet on the parent is eligible even when its primary changes.
        await execute("update initiatives set fleet_id=$1 where id=$2", other, parent);
        await slack(403, "authorise", event("enquiry"));
        await execute(
          "insert into initiative_fleets(organisation_id,initiative_id,fleet_id) values ($1,$2,$3)",
          organisationId,
          parent,
          fleetId,
        );
        const status = event("status");
        const admission = await slack(200, "admit", status);

        // A child assignment takes precedence even for an already admitted command.
        await execute("update initiatives set fleet_id=$1 where id=$2", other, initiativeId);
        await slack(403, "apply", status, admission.admissionId);
        await call(403, admin, url, "PUT", {
          previousGeneration: rotated.generation,
          route: input,
        });
        await execute("update initiatives set fleet_id=null where id=$1", initiativeId);
        await slack(200, "authorise", event("enquiry"));

        await execute("delete from initiative_fleets where initiative_id=$1", parent);
        await execute("update initiatives set fleet_id=null where id=$1", parent);
        await slack(403, "authorise", event("enquiry"));

        // A direct match cannot bypass an archived branch.
        await execute("update initiatives set fleet_id=$1 where id=$2", fleetId, initiativeId);
        await execute("update initiatives set archived=true where id=$1", parent);
        await expect(f.run((links) => links.verify(f.slack))).rejects.toMatchObject({
          status: 403,
        });
      } finally {
        await f.close();
      }
    },
    30000,
  );

  test.skipIf(engine === "postgres" && !testDatabase)(
    `route management is live, generation checked and audited on ${engine}`,
    async () => {
      const f = await chatLinksFixture(engine);
      try {
        const { call, admin, member, legacy, secret } = f;
        const path = "/project-chat/routes";
        const { id, generation, ...input } = legacy;
        const url = path + "/" + id;
        await call(403, member, path, "GET");
        await call(403, member, path, "POST", input);
        const list = await call(200, admin, path, "GET");
        expect(list).toHaveLength(4);
        expect(JSON.stringify(list)).not.toContain(secret);
        await call(400, admin, path, "POST", input);
        const route = { ...input, conversationId: randomUUID() };
        await call(400, admin, path, "POST", { ...route, generation });
        await call(400, admin, path, "POST", { ...route, sharedReads: true });
        await call(403, admin, path, "POST", { ...route, people: { U1: f.officerId } });
        await call(403, admin, path, "POST", { ...route, projectId: randomUUID() });
        const created = await call(200, admin, path, "POST", route);
        await relay(f, created)(200, "authorise", event("enquiry"));
        const change = { previousGeneration: generation, route: input };
        await call(403, member, url, "PUT", change);
        await call(409, admin, url, "PUT", { ...change, previousGeneration: randomUUID() });
        const rotated = await call(200, admin, url, "PUT", change);
        expect(rotated.id).toBe(id);
        expect(rotated.generation).not.toBe(generation);
        await relay(f, legacy)(403, "authorise", event("enquiry"));
        await relay(f, rotated)(200, "authorise", event("enquiry"));
        await call(409, admin, url, "PUT", change);
        await call(200, admin, url, "PUT", { previousGeneration: rotated.generation, route: null });
        await relay(f, rotated)(403, "authorise", event("enquiry"));
        await call(409, admin, url, "PUT", change);
        const audit = (await call(200, admin, "/audit?entityType=ProjectChatRoute", "GET")).items;
        expect(audit.map((item: { action: string }) => item.action).sort()).toEqual([
          "projectChat.routeCreated",
          "projectChat.routeDisabled",
          "projectChat.routeRotated",
        ]);
        expect(JSON.stringify(audit)).not.toContain(route.conversationId);
        for (const current of await call(200, admin, path, "GET"))
          await call(200, admin, path + "/" + current.id, "PUT", {
            previousGeneration: current.generation,
            route: null,
          });
        await f.restart();
        expect(await call(200, admin, path, "GET")).toEqual([]);
        await call(404, member, "/project-chat/slack/T1/challenge");
        await relay(f, legacy)(403, "authorise", event("enquiry"));
        await f.execute(
          "update project_chat_routes set routes=$1 where organisation_id=$2",
          "[{}]",
          f.organisationId,
        );
        await call(500, admin, path, "GET");
        await call(403, member, path, "GET");
        await relay(f, legacy)(403, "authorise", event("enquiry"));
        await f.execute(
          "update project_chat_routes set routes=$1 where organisation_id=$2",
          "[]",
          f.organisationId,
        );
        expect(await call(200, admin, path, "GET")).toEqual([]);
      } finally {
        await f.close();
      }
    },
    30000,
  );

  test.skipIf(engine === "postgres" && !testDatabase)(
    `signed project chat retries and live access on ${engine}`,
    async () => {
      const fixture = await chatLinksFixture(engine);
      try {
        await exercise(fixture);
      } finally {
        await fixture.close();
      }
    },
    30000,
  );
}
