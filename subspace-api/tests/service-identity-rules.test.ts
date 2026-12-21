import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { signsApiRequests } from "../src/agent-keys";
import { documentedApi } from "../src/api";
import type { Member } from "../src/identity";
import type { Caller } from "../src/people";
import { serviceMayCall } from "../src/service-access";
import { serviceProposalRules } from "../src/stores/decision-writes/creation-rules";
import type { ServiceSwitch } from "../src/stores/service-switch/guard";
import type { ServiceAgentEdits } from "../src/stores/service-agents/contract";
import { enrolServiceAgentWith } from "../src/stores/service-agents/policy";
import { agentKey } from "./certificates";

describe("service identity rules", () => {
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
  const recheck = (standing: {
    active: boolean;
    role: "admin" | "member";
    credential: boolean;
  }) => ({
    membership: () =>
      Effect.succeed({ active: standing.active, role: standing.role, tokenRole: null }),
    credentialActive: () => Effect.succeed(standing.credential),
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
    const rulesFor = (standing: Parameters<typeof recheck>[0]) =>
      serviceProposalRules(
        { recheck: recheck(standing) } as unknown as Parameters<typeof serviceProposalRules>[0],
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
  });

  test("enrolment re-reads the administrator under the lock", async () => {
    const admin = {
      id: crypto.randomUUID(),
      organisationId,
      role: "admin",
      agentRank: null,
      roleSource: "provisioned",
      tokenGrant: null,
      tokenExpiresAt: 0,
    } as unknown as Caller;
    const store = {
      transaction: <A, E>(
        _member: Member,
        work: (tx: ServiceAgentEdits, serviceSwitch: ServiceSwitch) => Effect.Effect<A, E>,
      ) =>
        work(
          {
            recheck: recheck({ active: true, role: "member", credential: true }),
          } as unknown as ServiceAgentEdits,
          // Never read: the demoted administrator is refused first, and only a guarded transaction
          // can make a switch reading.
          undefined as unknown as ServiceSwitch,
        ),
    };
    const refused = await Effect.runPromise(
      Effect.flip(
        enrolServiceAgentWith(store, admin, {
          name: "Engineer",
          model: "example-model",
          fleet: "alpha",
          projectId: crypto.randomUUID(),
          certificate: agentKey().certificate,
        }),
      ),
    );
    expect(refused).toMatchObject({ status: 403 });
  });
});
