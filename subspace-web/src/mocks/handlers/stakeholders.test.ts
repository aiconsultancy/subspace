import { describe, expect, it } from "vitest";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { setApiMode, setPersona } from "@/mocks/state.ts";
import { request, send } from "@/test/mock-requests.ts";

import { applyMockInitiativeEdit } from "./admin.ts";

const mobile = `/initiatives/${initiativeIds.mobile}/stakeholders`;

const valid = {
  name: "Alex Vale",
  role: "Release lead",
  teamsHandle: "alex@example.test",
};

describe("stakeholder mock API", () => {
  it("requires a real initiative and only exposes a visible initiative's contacts", async () => {
    setPersona("waiting");
    expect((await request(mobile)).status).toBe(404);
    expect((await send("POST", mobile, valid)).status).toBe(404);
  });

  it("allows owner writes in organisation mode and requires admin access in scoped mode", async () => {
    setPersona("owner");
    expect((await send("POST", mobile, valid)).status).toBe(403);
    setApiMode("organisation");
    expect((await send("POST", mobile, valid)).status).toBe(201);
  });

  it("refuses an archived branch, agent links and missing contact handles", async () => {
    expect(
      (await send("POST", mobile, { ...valid, userId: people.lynx.id })).status,
    ).toBe(400);
    expect(
      (await send("POST", mobile, { ...valid, teamsHandle: null })).status,
    ).toBe(400);
    applyMockInitiativeEdit(initiativeIds.mobile, { archived: true });
    expect((await send("POST", mobile, valid)).status).toBe(409);
  });
});
