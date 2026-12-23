import { describe, expect, it } from "vitest";

import { setApiMode, setPersona } from "@/mocks/state.ts";
import { call, send } from "@/test/mock-requests.ts";

import { workflows } from "./project-store.ts";

const path = "/projects/PLAT";
const workflow = path + "/workflow-states";
const states = workflows["PLAT"] ?? [];
const used = states.find((state) => state.name === "In review")?.id;
const remove = `${workflow}/${String(used)}?version=1`;

describe("project settings writes", () => {
  it("refuses changes outside the project lead's scope", async () => {
    setPersona("contributor");
    expect(
      (await send("PUT", path, { version: 1, name: "Change" })).status,
    ).toBe(403);
    expect((await send("PUT", workflow, { version: 1, states })).status).toBe(
      403,
    );
    expect((await call(remove, { method: "DELETE" })).status).toBe(403);
    expect(
      (await send("POST", "/projects/MOB/archive", { version: 1 })).status,
    ).toBe(403);
    expect(
      (await send("POST", "/projects/LEG/unarchive", { version: 1 })).status,
    ).toBe(403);
  });

  it("validates project dates and versions on archive and restore", async () => {
    expect(
      (
        await send("PUT", path, {
          version: 1,
          name: "Change",
          targetDate: "2020-01-01",
        })
      ).status,
    ).toBe(422);
    expect((await send("POST", path + "/archive", { version: 2 })).status).toBe(
      409,
    );
    expect((await send("POST", path + "/archive", { version: 1 })).status).toBe(
      200,
    );
    expect(
      (await send("POST", path + "/unarchive", { version: 1 })).status,
    ).toBe(409);
    expect(
      (await send("PUT", path, { version: 2, name: "Change" })).status,
    ).toBe(409);
  });

  it("keeps all states, unique names, one open default and the version when unchanged", async () => {
    expect(
      (await send("PUT", workflow, { version: 1, states: states.slice(1) }))
        .status,
    ).toBe(400);
    expect(
      (
        await send("PUT", workflow, {
          version: 1,
          states: states.map((state) => ({ ...state, name: "Done" })),
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await send("PUT", workflow, {
          version: 1,
          states: states.map((state) => ({
            ...state,
            isDefault: state.type === "completed",
          })),
        })
      ).status,
    ).toBe(400);
    expect((await send("PUT", workflow, { version: 2, states })).status).toBe(
      409,
    );
    await expect(
      call(workflow, { method: "PUT", body: { version: 1, states } }),
    ).resolves.toMatchObject({ body: { version: 1 } });
  });

  it("validates the replacement before changing issues", async () => {
    expect((await call(remove, { method: "DELETE" })).status).toBe(409);
    expect(
      (
        await call(remove + "&replacementStateId=" + String(used), {
          method: "DELETE",
        })
      ).status,
    ).toBe(400);
    expect((await call("/issues/PLAT-3")).body).toMatchObject({
      state: { name: "In review" },
    });
  });
});

describe("project assignment", () => {
  const change = { version: 1, initiativeId: null };
  const assign = "/projects/MOB/initiative";

  it("rejects archived projects, named approvers and stale versions", async () => {
    await expect(
      call("/projects/LEG/initiative", {
        method: "PUT",
        body: { ...change, version: 2 },
      }),
    ).resolves.toMatchObject({
      status: 409,
      body: { detail: "Unarchive the project before editing." },
    });
    expect((await send("PUT", path + "/initiative", change)).status).toBe(409);
    await expect(
      call(assign, { method: "PUT", body: { ...change, version: 2 } }),
    ).resolves.toMatchObject({ status: 409, body: { currentVersion: 1 } });
    expect((await send("PUT", assign, { ...change, version: 0 })).status).toBe(
      400,
    );
  });

  it("hides unreadable projects and checks the caller before reporting stale versions", async () => {
    setPersona("viewer");
    expect((await send("PUT", assign, change)).status).toBe(404);
    setPersona("contributor");
    expect((await send("PUT", assign, { ...change, version: 2 })).status).toBe(
      403,
    );
    setApiMode("organisation");
    expect((await send("PUT", path + "/initiative", change)).status).toBe(403);
  });

  it("lets admins read a detached project but removes scoped access even with a direct role", async () => {
    expect((await send("PUT", assign, change)).status).toBe(200);
    expect((await call("/projects/MOB")).body).toMatchObject({
      initiativeId: null,
      version: 2,
    });
    setPersona("many-projects");
    expect((await call("/projects/MOB")).status).toBe(404);
    setPersona("contributor");
    expect((await call("/projects/MOB")).status).toBe(404);
  });
});
