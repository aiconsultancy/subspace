import { describe, expect, it } from "vitest";

import { call } from "@/test/mock-requests.ts";

import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import { setApiMode, setPersona } from "@/mocks/state.ts";

async function listed(query: string) {
  const { status, body } = await call<{ items: { id: string }[] }>(
    `/users?${query}`,
  );

  expect(status).toBe(200);

  return body.items.map(({ id }) => id);
}

describe("the people of several projects", () => {
  it("lists those that each project lists, once, whatever the case of its key", async () => {
    setPersona("contributor");
    const platform = await listed("project=PLAT");
    const mobile = await listed("project=MOB");
    const both = await listed("projectKeys=plat&projectKeys=MOB");

    expect(both.toSorted()).toStrictEqual(
      [...new Set([...platform, ...mobile])].toSorted(),
    );
    expect(both).toContain(people.rui.id);
  });

  it("lists nobody for a key that names no project, in both access modes", async () => {
    await expect(listed("projectKeys=NONE")).resolves.toStrictEqual([]);
    setApiMode("organisation");
    await expect(listed("projectKeys=NONE")).resolves.toStrictEqual([]);
    await expect(
      listed("projectKeys=NONE&projectKeys=plat"),
    ).resolves.toStrictEqual(await listed("project=PLAT"));
  });

  it.each([
    ["project=MOB", "Name one project or several, not both."],
    ["decisionAssignees=true", "Choose a project to list decision assignees."],
    [
      `reviewInitiative=${initiativeIds.platform}`,
      "Choose an initiative and human reviewers only.",
    ],
    [
      "view=initiativeAccess",
      "The initiative access view is for the whole organisation.",
    ],
  ])("refuses projectKeys with %s, as the API does", async (other, detail) => {
    await expect(
      call(`/users?projectKeys=PLAT&${other}`),
    ).resolves.toMatchObject({ status: 400, body: { detail } });
  });
});
