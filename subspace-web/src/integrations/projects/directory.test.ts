import { describe, expect, it } from "vitest";

import { createTestServices, signInAs } from "@/test/services.ts";

import {
  fetchProjectDirectory,
  liveProjectKeys,
  projectByKey,
} from "./directory.ts";

describe("the project directory", () => {
  it("holds every readable project, archived ones included", async () => {
    const services = createTestServices();

    await signInAs(services, "admin");

    const projects = await fetchProjectDirectory(services.api);

    expect(projects.map((project) => project.key).toSorted()).toStrictEqual([
      "LEG",
      "MOB",
      "PLAT",
      "WEB",
    ]);
    expect(liveProjectKeys(projects)).toStrictEqual(
      new Set(["PLAT", "MOB", "WEB"]),
    );
    expect(projectByKey(projects, "plat")?.name).toBe("Platform API");
  });

  it("holds only the initiatives' projects a viewer can read", async () => {
    const services = createTestServices();

    await signInAs(services, "viewer");

    const projects = await fetchProjectDirectory(services.api);

    expect(projects.map((project) => project.key).toSorted()).toStrictEqual([
      "LEG",
      "PLAT",
      "WEB",
    ]);
  });
});
