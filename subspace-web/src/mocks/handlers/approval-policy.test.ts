import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { setPersona } from "@/mocks/state.ts";
import { call, send } from "@/test/mock-requests.ts";

const path = "/projects/PLAT";
const candidates = path + "/human-approval-candidates";
const update = { version: 1, name: "Platform API" };

describe("project approval API", () => {
  it("exposes writable human candidates only to the project lead or an administrator", async () => {
    expect((await call(candidates)).body).toStrictEqual({
      items: [people.ada, people.rui, people.jane, people.joe].map(
        (person) => ({
          userId: person.id,
          displayName: person.displayName,
        }),
      ),
    });
    setPersona("contributor");
    expect((await call(candidates)).status).toBe(403);
    expect((await call("/projects/MOB/human-approval-candidates")).status).toBe(
      200,
    );
    expect(
      (
        await send("PUT", path, {
          ...update,
          requireFrontendDesignApproval: false,
        })
      ).status,
    ).toBe(403);
  });

  it("keeps requirement reads within the caller's projects", async () => {
    setPersona("viewer");
    expect((await call(path + "/review-requirements")).status).toBe(200);
    expect((await call("/projects/MOB/review-requirements")).status).toBe(404);
    expect((await call("/projects/MOB/human-approval-candidates")).status).toBe(
      404,
    );
  });

  it("rejects invalid changes atomically", async () => {
    const group = { mode: "any", approvers: [people.ada.id] };
    const tooMany = Array.from({ length: 11 }, () => ({ model: "Example" }));

    for (const changes of [
      {
        humanApprovalRules: {
          design: { ...group, approvers: [people.ada.id, people.ada.id] },
        },
      },
      {
        humanApprovalRules: {
          design: { ...group, approvers: [people.noor.id] },
        },
      },
      { humanApprovalRules: { spec: group } },
      { humanApprovalApprovers: { general: people.ada.id } },
      { reviewRequirements: { design: tooMany } },
      {
        reviewRequirements: {
          spec: [{ model: "Example", reasoning: "unknown" }],
        },
      },
    ]) {
      expect((await send("PUT", path, { ...update, ...changes })).status).toBe(
        400,
      );
    }

    expect((await call(path)).body).toMatchObject({ version: 1 });
  });

  it("refuses a retired type as a new requirement and a stale model update", async () => {
    const mobile = "/projects/MOB";
    expect(
      (
        await send("PUT", mobile, {
          ...update,
          requiredHumanApprovalTypes: ["00000000-0000-4000-8000-000000000953"],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send("PUT", path, {
          ...update,
          version: 2,
          reviewRequirements: {},
        })
      ).status,
    ).toBe(409);
    expect((await call(path + "/review-requirements")).body).toMatchObject({
      version: 1,
      kinds: { spec: [{ model: "Example planner" }] },
    });
  });
});
