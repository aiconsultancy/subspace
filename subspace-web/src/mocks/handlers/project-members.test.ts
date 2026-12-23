import { describe, expect, it } from "vitest";

import { people } from "@/mocks/fixtures/people.ts";
import { setPersona } from "@/mocks/state.ts";
import { get, json, request, send } from "@/test/mock-requests.ts";

import type { Project } from "@/integrations/projects/types.ts";

async function setup() {
  setPersona("project-admin");
  const project = await json<Project>(await get("/projects/PLAT"));
  const path = `/projects/${project.id}/members`;
  const member = `${path}/${people.noor.id}`;
  const grant = { version: project.version, role: "viewer" };

  return { project, path, member, grant };
}

describe("mock project memberships", () => {
  it("enforces paging and project version checks", async () => {
    const { project, path, member, grant } = await setup();
    expect((await get(`${path}?limit=101`)).status).toBe(400);
    expect((await send("PUT", member, grant)).status).toBe(200);
    expect(
      (
        await request(`${member}?version=${project.version}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(409);
  });

  it("rejects a missing version before comparing versions", async () => {
    const { member } = await setup();
    expect((await send("PUT", member, { role: "viewer" })).status).toBe(400);
    expect((await request(member, { method: "DELETE" })).status).toBe(400);
  });

  it("refuses non-administrators", async () => {
    const { path, member, grant } = await setup();
    setPersona("viewer");
    expect((await get(path)).status).toBe(403);
    expect((await send("PUT", member, grant)).status).toBe(403);
    expect(
      (await request(`${member}?version=2`, { method: "DELETE" })).status,
    ).toBe(403);
  });
});
