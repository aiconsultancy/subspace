import { act, screen } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { projectKeys } from "@/integrations/projects/keys.ts";
import { rememberProject } from "@/integrations/projects/selection.ts";
import { readableProjects } from "@/mocks/scope.ts";
import { setPersona } from "@/mocks/state.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

const directoryPath = "*/api/v1/projects";

function holdNextDirectory() {
  const started = Promise.withResolvers<undefined>();
  const held = Promise.withResolvers<undefined>();

  server.use(
    http.get(
      directoryPath,
      async () => {
        started.resolve(undefined);
        await held.promise;

        return undefined;
      },
      { once: true },
    ),
  );

  return {
    started: started.promise,
    release: () => held.resolve(undefined),
  };
}

describe("checking current landing access", () => {
  it("waits for a fresh read before using a project from the cache", async () => {
    const services = createTestServices();
    setPersona("many-projects");
    rememberProject("MOB");
    services.queryClient.setQueryData(
      projectKeys.directory,
      readableProjects(),
    );
    const directory = holdNextDirectory();

    const { router } = await renderApp("/", {
      persona: "one-project",
      services,
    });

    try {
      await directory.started;
      await screen.findByText("Checking project access");
      expect(router.state.location.pathname).toBe("/");
      expect(
        screen.queryByRole("button", { name: "Mobile app MOB" }),
      ).toBeNull();
    } finally {
      directory.release();
    }

    await expect(
      screen.findByRole("heading", { name: "Platform API", level: 1 }),
    ).resolves.toBeVisible();
  });

  it("keeps the chooser visible and waits for confirmation during a refresh", async () => {
    const { services, router } = await renderApp("/", {
      persona: "many-projects",
    });

    await screen.findByRole("heading", { name: "Choose a project" });
    const directory = holdNextDirectory();

    setPersona("one-project");
    act(() => {
      void services.queryClient.invalidateQueries({
        queryKey: projectKeys.directory,
      });
    });

    try {
      await directory.started;
      expect(
        screen.getByRole("button", { name: "Mobile app MOB" }),
      ).toBeVisible();
      expect(router.state.location.pathname).toBe("/");
    } finally {
      directory.release();
    }

    await expect(
      screen.findByRole("heading", { name: "Platform API", level: 1 }),
    ).resolves.toBeVisible();
  });

  it("keeps the chooser and shows a notice when a refresh fails", async () => {
    const { services } = await renderApp("/", { persona: "many-projects" });
    await screen.findByRole("heading", { name: "Choose a project" });
    server.use(
      http.get(directoryPath, () => new HttpResponse(null, { status: 503 })),
    );

    await act(async () =>
      services.queryClient.invalidateQueries({
        queryKey: projectKeys.directory,
      }),
    );

    expect(
      screen.getByRole("button", { name: "Platform API PLAT" }),
    ).toBeVisible();
    await expect(
      screen.findByText(/^Showing what was last read/u),
    ).resolves.toBeVisible();
  });
});
