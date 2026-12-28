import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { rememberProject } from "@/integrations/projects/selection.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { openSearch, searchRows } from "@/test/search.ts";

function noProjects() {
  server.use(
    http.get("*/api/v1/projects", () => HttpResponse.json({ items: [] })),
  );
}

describe("Needs you in search, for a contributor to projects alone", () => {
  it.each([
    [
      "is offered when All projects is saved",
      () => rememberProject("all"),
      true,
    ],
    ["is offered when there are no projects", noProjects, true],
    ["is not when home asks for a project", () => undefined, false],
  ])("%s", async (_, prepare, offered) => {
    prepare();

    const { services } = await renderApp("/issues/mine", {
      persona: "many-projects",
    });

    await openSearch();
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(searchRows("Go to").includes("Needs you")).toBe(offered);
  });
});
