import { describe, expect, it } from "vitest";

import { apiErrorFor } from "@/lib/api/errors.ts";
import { projects } from "@/mocks/fixtures/projects.ts";

import { rememberProject, resolveProjectSelection } from "./selection.ts";

describe("project selection", () => {
  it("distinguishes a loading directory, a failed read and an empty directory", () => {
    const error = apiErrorFor(500, null);

    expect(resolveProjectSelection(undefined, undefined, null)).toStrictEqual({
      status: "loading",
    });
    expect(resolveProjectSelection(undefined, undefined, error)).toStrictEqual({
      status: "failed",
      error,
    });
    expect(resolveProjectSelection(undefined, [], null)).toStrictEqual({
      status: "empty",
      projects: [],
    });
  });

  it("uses the first open project when there is no choice, and honours the URL over storage", () => {
    expect(resolveProjectSelection(undefined, projects, null)).toMatchObject({
      status: "selected",
      project: { key: "PLAT" },
    });
    rememberProject("MOB");
    expect(resolveProjectSelection(undefined, projects, null)).toMatchObject({
      status: "selected",
      project: { key: "MOB" },
    });
    expect(resolveProjectSelection(" plat ", projects, null)).toMatchObject({
      status: "selected",
      project: { key: "PLAT" },
    });
  });

  it.each(["LEG", "UNKNOWN"])(
    "reports an explicit unavailable project %s as missing",
    (key) => {
      const open = projects.filter(({ archived }) => !archived);

      expect(resolveProjectSelection(key, projects, null)).toStrictEqual({
        status: "missing",
        projects: open,
      });
    },
  );

  it.each(["LEG", "UNKNOWN"])(
    "falls back when the remembered project %s is unavailable",
    (key) => {
      rememberProject(key);
      expect(resolveProjectSelection(undefined, projects, null)).toMatchObject({
        status: "selected",
        project: { key: "PLAT" },
      });
      expect(
        resolveProjectSelection(
          undefined,
          projects.filter(({ archived }) => archived),
          null,
        ),
      ).toStrictEqual({
        status: "empty",
        projects: [],
      });
    },
  );
});
