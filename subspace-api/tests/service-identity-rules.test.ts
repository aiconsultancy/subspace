import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { OpenApi } from "effect/http-api";
import { signsApiRequests } from "../src/agent-keys";
import { documentedApi } from "../src/api";
import type { Member, ServiceGrant } from "../src/identity";
import { serviceMayCall } from "../src/service-access";
import { serviceProposalRules } from "../src/stores/decision-writes/creation-rules";

describe("service identity rules", () => {
  test("the published enrolment operation has only refusal responses", () => {
    const operation = OpenApi.fromApi(documentedApi).paths["/api/v1/service-identities"]?.post;
    expect(operation).toBeDefined();
    expect(operation?.requestBody).toBeUndefined();
    expect(Object.keys(operation!.responses)).toEqual(["401", "403", "409", "500"]);
  });

  test("only the decision search, read and create endpoints and their comments are marked", () => {
    const marked = Object.values(documentedApi.groups)
      .flatMap((group) => Object.values(group.endpoints))
      .filter(serviceMayCall)
      .map((endpoint) => `${endpoint.method} ${endpoint.path}`)
      .sort();
    expect(marked).toEqual([
      "GET /api/v1/decisions",
      "GET /api/v1/decisions/:id",
      "GET /api/v1/decisions/:id/comments",
      "GET /api/v1/decisions/:id/comments/:commentId",
      "GET /api/v1/decisions/:id/comments/:root/replies",
      "POST /api/v1/decisions",
      "POST /api/v1/decisions/:id/comments",
    ]);
  });

  test("a service key signs with decisions alone, which no other key may use", () => {
    expect(signsApiRequests(["decisions"], true)).toBe(true);
    expect(signsApiRequests(["api"], true)).toBe(false);
    // Read without its service row, as an API from before service identities reads it.
    expect(signsApiRequests(["decisions"], false)).toBe(false);
    expect(signsApiRequests(["api", "decisions"], false)).toBe(false);
    expect(signsApiRequests(["api", "irc"], false)).toBe(true);
  });

  const organisationId = crypto.randomUUID();
  const recheck = (
    standing: {
      active: boolean;
      role: "admin" | "member";
      credential: boolean;
    },
    grant?: ServiceGrant,
  ) => ({
    membership: () =>
      Effect.succeed({ active: standing.active, role: standing.role, tokenRole: null }),
    credentialActive: () => Effect.succeed(standing.credential),
    serviceGrant: () => Effect.succeed(grant),
  });

  test("a service write is refused once its credential is revoked or it is deactivated", async () => {
    const projectId = crypto.randomUUID();
    const member = {
      id: crypto.randomUUID(),
      organisationId,
      agentRank: "crew",
      displayName: "Engineer",
      agentModel: "example-model",
      keyCredential: { id: crypto.randomUUID(), scopes: ["decisions"] },
    } as unknown as Member;
    const service = {
      projectId,
      assigneeId: crypto.randomUUID(),
      enrolledById: crypto.randomUUID(),
    };
    member.service = service;
    const rulesFor = (
      standing: Parameters<typeof recheck>[0],
      grant: ServiceGrant | null = service,
    ) =>
      serviceProposalRules(
        { recheck: recheck(standing, grant ?? undefined) } as unknown as Parameters<
          typeof serviceProposalRules
        >[0],
        member,
        service,
      );
    const input = {
      projectId,
      title: "Update?",
      decidedOn: "2026-12-21",
      decision: "Choose.",
    };
    for (const [standing, detail] of [
      [{ active: true, role: "member", credential: false }, "revoked"],
      [{ active: false, role: "member", credential: true }, "active organisation membership"],
    ] as const) {
      const rules = rulesFor(standing);
      const refused = await Effect.runPromise(Effect.flip(rules.admit(input)));
      expect(refused).toMatchObject({ status: 403 });
      expect(refused).toMatchObject({ detail: expect.stringContaining(detail) });
    }
    await Effect.runPromise(
      rulesFor({ active: true, role: "member", credential: true }).admit(input),
    );
    // A grant that no longer stands under the lock refuses the write too.
    const unenrolled = await Effect.runPromise(
      Effect.flip(rulesFor({ active: true, role: "member", credential: true }, null).admit(input)),
    );
    expect(unenrolled).toMatchObject({ status: 403, detail: expect.stringContaining("enrolled") });
  });
});
