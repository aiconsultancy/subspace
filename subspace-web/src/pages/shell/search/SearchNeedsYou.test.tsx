import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { rememberProject } from "@/integrations/projects/selection.ts";
import { setPersona } from "@/mocks/state.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { openSearch, searchRows } from "@/test/search.ts";

import type { Me } from "@/integrations/identity/types.ts";

function noProjects() {
  server.use(
    http.get("*/api/v1/projects", () => HttpResponse.json({ items: [] })),
  );
}

describe("Needs you in search", () => {
  it.each([
    [
      "is offered when All projects is saved",
      () => rememberProject("all"),
      true,
    ],
    ["is offered to a contributor without projects", noProjects, true],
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

  it("waits for the projects that decide what home shows", async () => {
    const held = Promise.withResolvers<undefined>();

    server.use(
      http.get("*/api/v1/projects", async () => {
        await held.promise;

        return HttpResponse.json({ items: [] });
      }),
    );
    await renderApp("/issues/mine", { persona: "many-projects" });
    await openSearch();
    expect(searchRows("Go to")).toContain("Inbox");
    expect(searchRows("Go to")).not.toContain("Needs you");

    held.resolve(undefined);
    await expect(
      screen.findByRole("option", { name: "Needs you" }),
    ).resolves.toBeVisible();
  });

  it("is not offered to an agent, whose home is My issues", async () => {
    setPersona("contributor");

    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({ ...me, kind: "agent" }),
      ),
    );
    await renderApp("/issues/mine", { persona: "contributor" });
    await openSearch();

    expect(searchRows("Go to")).toContain("Inbox");
    expect(searchRows("Go to")).not.toContain("Needs you");
  });
});
