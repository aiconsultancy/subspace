import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { OpenApi } from "effect/http-api";
import { signsApiRequests } from "../src/agent-keys";
import { documentedApi } from "../src/api";
import type { Member, ServiceGrant } from "../src/identity";
import { serviceMayCall } from "../src/service-access";
import { serviceRulesUnderLock } from "../src/stores/decision-writes/creation-rules";

describe("service identity rules", () => {
  test("the published enrolment operation has only refusal responses", () => {
    const operation = OpenApi.fromApi(documentedApi).paths["/api/v1/service-identities"]?.post;
    expect(operation).toBeDefined();
    expect(operation?.requestBody).toBeUndefined();
    expect(Object.keys(operation!.responses)).toEqual(["401", "403", "409", "500"]);
  });

  test("service identities can use the confined decision routes and the empty fleet list", () => {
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
      "GET /api/v1/me/fleets",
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
  type Standing = { active: boolean; role: "admin" | "member"; credential: boolean };
  /** The caller as it stands under the lock: its membership, its key and its service grant. */
  const recheck = ({ standing, grant }: { standing: Standing; grant?: ServiceGrant }) => ({
    membership: () =>
      Effect.succeed({ active: standing.active, role: standing.role, tokenRole: null }),
    credentialActive: () => Effect.succeed(standing.credential),
    serviceGrant: () => Effect.succeed(grant),
  });

  test("a service write is refused unless it still stands, and uses its grant as it stands", async () => {
    const projectId = crypto.randomUUID();
    const member = {
      id: crypto.randomUUID(),
      organisationId,
      agentRank: "crew",
      displayName: "Engineer",
      agentModel: "example-model",
      keyCredential: { id: crypto.randomUUID(), scopes: ["decisions"] },
    } as unknown as Member;
    const signedIn = {
      projectId,
      assigneeId: crypto.randomUUID(),
      enrolledById: crypto.randomUUID(),
    };
    member.service = signedIn;
    const rulesUnder = (under: Parameters<typeof recheck>[0]) =>
      serviceRulesUnderLock(
        { recheck: recheck(under) } as unknown as Parameters<typeof serviceRulesUnderLock>[0],
        member,
      );
    const standing = { active: true, role: "member", credential: true } as const;
    for (const [refusedStanding, detail] of [
      [{ ...standing, credential: false }, "revoked"],
      [{ ...standing, active: false }, "active organisation membership"],
    ] as const) {
      const refused = await Effect.runPromise(
        Effect.flip(rulesUnder({ standing: refusedStanding, grant: signedIn })),
      );
      expect(refused).toMatchObject({ status: 403, detail: expect.stringContaining(detail) });
    }
    // A grant that no longer stands under the lock refuses the write too.
    const unenrolled = await Effect.runPromise(Effect.flip(rulesUnder({ standing })));
    expect(unenrolled).toMatchObject({ status: 403, detail: expect.stringContaining("enrolled") });
    // The grant read under the lock, not the one from sign-in, decides who may be named.
    const replaced = { ...signedIn, assigneeId: crypto.randomUUID() };
    const rules = await Effect.runPromise(rulesUnder({ standing, grant: replaced }));
    const named = await Effect.runPromise(
      Effect.flip(rules.assignee(signedIn.assigneeId, { id: projectId, initiativeId: null })),
    );
    expect(named).toMatchObject({ status: 400 });
  });
});
