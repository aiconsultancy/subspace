import { describe, expect, it } from "vitest";

import {
  milestoneNamed,
  milestonesByProject,
} from "@/mocks/fixtures/milestones.ts";
import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";

import type { components } from "@/lib/api/generated/schema.d.ts";

const milestones = milestonesByProject["WEB"] ?? [];
const usage = milestoneNamed("WEB", "M1 Follow usage");

async function list(query = "", project = "WEB") {
  return call<components["schemas"]["MilestonePage"]>(
    `/projects/${project}/milestones${query}`,
  );
}

describe("the milestones mock", () => {
  it("lists a project's milestones with the counts of the whole project", async () => {
    const counts = {
      totalCount: milestones.length,
      doneCount: 1,
      today: new Date().toISOString().slice(0, 10),
      timeZone: "UTC",
    };

    await expect(list()).resolves.toStrictEqual({
      status: 200,
      body: { items: milestones, nextCursor: null, ...counts },
    });
    await expect(
      list(`?milestoneId=${usage?.id}&limit=1`),
    ).resolves.toStrictEqual({
      status: 200,
      body: { items: [usage], nextCursor: null, ...counts },
    });
  });

  it("leaves the descriptions out when the request says so", async () => {
    const { body } = await list("?includeContent=false");

    expect(body.items).toStrictEqual(
      milestones.map((milestone) => ({
        ...milestone,
        description: null,
        contentIncluded: false,
      })),
    );
  });

  it.each(["M1", "11111111-1111-1111-1111-111111111111"])(
    "refuses the milestone ID %j, as the API's schema does",
    async (id) => {
      await expect(list(`?milestoneId=${id}`)).resolves.toMatchObject({
        status: 400,
      });
    },
  );

  it("takes a limit from 1 to 200, and 50 by default", async () => {
    await expect(list("?limit=2")).resolves.toMatchObject({
      body: { items: milestones.slice(0, 2), nextCursor: "2" },
    });
    await expect(list("?limit=201")).resolves.toMatchObject({
      status: 400,
      body: { detail: "Use a limit from 1 to 200 (default 50)." },
    });
  });

  it("answers 404 for a project the persona can't read", async () => {
    await expect(list("", "MOB")).resolves.toMatchObject({ status: 200 });

    setPersona("viewer");

    await expect(list("", "MOB")).resolves.toMatchObject({ status: 404 });
  });
});
