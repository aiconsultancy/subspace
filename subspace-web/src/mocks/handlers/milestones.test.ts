import { describe, expect, it } from "vitest";

import {
  milestoneNamed,
  milestonesByProject,
} from "@/mocks/fixtures/milestones.ts";
import { workflows } from "@/mocks/fixtures/issues.ts";
import { setPersona } from "@/mocks/state.ts";
import { storedIssue } from "@/test/issues.ts";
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

    await expect(list()).resolves.toMatchObject({
      status: 200,
      body: {
        items: milestones.map(({ name, description, status }) => ({
          name,
          description,
          status,
          contentIncluded: true,
        })),
        nextCursor: null,
        ...counts,
      },
    });
    await expect(
      list(`?milestoneId=${usage?.id}&limit=1`),
    ).resolves.toMatchObject({
      status: 200,
      body: { items: [{ id: usage?.id }], nextCursor: null, ...counts },
    });
  });

  it("leaves the descriptions out when the request says so", async () => {
    const { body } = await list("?includeContent=false");

    expect(body.items).toMatchObject(
      milestones.map(({ name }) => ({
        name,
        description: null,
        contentIncluded: false,
      })),
    );
  });

  it("counts a milestone's issues, and says what finished it", async () => {
    const { body } = await list();

    const progress = body.items.map(
      ({ name, issueProgress, completionSource }) => [
        name,
        issueProgress?.done,
        issueProgress?.total,
        completionSource,
      ],
    );

    // The API sends null for a milestone that no issue names.
    expect(body.items.at(-1)?.issueProgress).toBeNull();
    expect(progress).toStrictEqual([
      ["M0 See invoices", 3, 3, "manualAndIssues"],
      ["M1 Follow usage", 2, 4, null],
      ["M2 Change plan", 0, 4, null],
      ["M3 Open to every customer", 4, 10, null],
      ["More languages", undefined, undefined, null],
    ]);
  });

  it("finishes a milestone with the last issue that counts", async () => {
    for (const [key, type] of [
      ["WEB-5", "completed"],
      ["WEB-10", "canceled"],
      ["WEB-11", "duplicate"],
    ] as const)
      storedIssue(key).stateId = String(
        workflows["WEB"]?.find((state) => state.type === type)?.id,
      );

    storedIssue("WEB-13").archivedAt = "2026-12-03T12:00:00Z";

    await expect(list(`?milestoneId=${usage?.id}`)).resolves.toMatchObject({
      body: {
        items: [
          {
            status: "done",
            completionSource: "issues",
            issueProgress: { total: 1, done: 1, canceled: 1, duplicate: 1 },
          },
        ],
        doneCount: 2,
      },
    });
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
      body: {
        items: milestones.slice(0, 2).map(({ id }) => ({ id })),
        nextCursor: "2",
      },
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
