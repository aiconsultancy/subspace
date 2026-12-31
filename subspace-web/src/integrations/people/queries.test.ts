import { describe, expect, it } from "vitest";

import { projectScopes } from "./queries.ts";

const current = { features: ["peopleByProjects"] };

describe("projectScopes", () => {
  it("names several projects at once, in one order, up to the API's limit", () => {
    expect(projectScopes(["PLAT", "MOB"], current)).toStrictEqual([
      { projectKeys: ["MOB", "PLAT"] },
    ]);

    const keys = Array.from({ length: 101 }, (_, index) => `P${1000 + index}`);

    expect(projectScopes(keys.toReversed(), current)).toStrictEqual([
      { projectKeys: keys.slice(0, 100) },
      { projectKeys: keys.slice(100) },
    ]);
  });

  it("names one project as its assignee menus do", () => {
    expect(projectScopes(["PLAT"], current)).toStrictEqual([
      { project: "PLAT" },
    ]);
    expect(projectScopes([], current)).toStrictEqual([]);
  });

  it("asks an older API project by project", () => {
    expect(projectScopes(["PLAT", "MOB"], { features: [] })).toStrictEqual([
      { project: "PLAT" },
      { project: "MOB" },
    ]);
  });
});
