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
