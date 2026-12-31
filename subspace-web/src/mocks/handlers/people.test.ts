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
  it.each([
    ["contributor", people.rui],
    // Their only access is to the projects themselves.
    ["many-projects", people.tom],
  ] as const)(
    "lists those that each project lists, once, whatever the case of its key, to %s",
    async (persona, self) => {
      setPersona(persona);
      const platform = await listed("project=PLAT");
      const mobile = await listed("project=MOB");
      const both = await listed("projectKeys=plat&projectKeys=MOB");

      expect(both.toSorted()).toStrictEqual(
        [...new Set([...platform, ...mobile])].toSorted(),
      );
      expect(both).toContain(self.id);
    },
  );

  it("lists a person while a grant to the project is saved", async () => {
    setPersona("project-admin");
    const both = "projectKeys=PLAT&projectKeys=MOB";

    const { body } = await call<{ id: string; version: number }>(
      "/projects/PLAT",
    );

    const grant = `/projects/${body.id}/members/${people.mei.id}`;

    await expect(listed(both)).resolves.not.toContain(people.mei.id);

    const saved = await call<{ version: number }>(grant, {
      method: "PUT",
      body: { version: body.version, role: "viewer" },
    });

    await expect(listed(both)).resolves.toContain(people.mei.id);
    await expect(listed("projectKeys=MOB")).resolves.not.toContain(
      people.mei.id,
    );
    await call(`${grant}?version=${saved.body.version}`, { method: "DELETE" });
    await expect(listed(both)).resolves.not.toContain(people.mei.id);
  });

  it("searches names and email addresses before it cuts a page", async () => {
    const both = "projectKeys=PLAT&projectKeys=MOB";
    await expect(listed(`${both}&limit=1`)).resolves.not.toContain(
      people.rui.id,
    );

    for (const q of ["BARROS", "RUI@"])
      await expect(
        listed(`${both}&limit=1&q=${encodeURIComponent(q)}`),
      ).resolves.toStrictEqual([people.rui.id]);
  });

  it("lists nobody for a key that names no project, in both access modes", async () => {
    await expect(listed("projectKeys=NONE")).resolves.toStrictEqual([]);
    setApiMode("organisation");
    await expect(listed("projectKeys=NONE")).resolves.toStrictEqual([]);
    await expect(
      listed("projectKeys=NONE&projectKeys=plat"),
    ).resolves.toStrictEqual(await listed("project=PLAT"));
  });

  it("takes 1 to 100 keys, each a whole key", async () => {
    const keys = Array.from({ length: 100 }, () => "projectKeys=PLAT").join(
      "&",
    );

    await expect(listed(keys)).resolves.toStrictEqual(
      await listed("project=PLAT"),
    );

    for (const query of [
      `${keys}&projectKeys=MOB`,
      "projectKeys=",
      "projectKeys=%20PLAT",
      `projectKeys=${"P".repeat(121)}`,
    ])
      await expect(call(`/users?${query}`)).resolves.toMatchObject({
        status: 400,
        body: { detail: "The request contains invalid fields." },
      });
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
