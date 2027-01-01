import { http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { server } from "@/test/msw-server.ts";
import { renderWithProviders } from "@/test/render.tsx";
import { createPageServices } from "@/test/services.ts";

import { useWatchAllProjects, useWatchOthers } from "./activity.ts";

const others = ["LEG", "WEB"];

function Others() {
  useWatchOthers(others);

  return null;
}

function All() {
  useWatchAllProjects();

  return null;
}

describe("the projects that a page watches beside its own", () => {
  // LEG is archived: the API refuses a stream that names it.
  it.each([
    { Page: Others, watched: ["WEB"] },
    { Page: All, watched: ["MOB", "PLAT", "WEB"] },
  ])(
    "are those the directory lists as live, and none before it has loaded: $watched",
    async ({ Page, watched }) => {
      const asked = Promise.withResolvers<undefined>();
      const answer = Promise.withResolvers<undefined>();

      server.use(
        http.get("*/api/v1/projects", async () => {
          asked.resolve(undefined);
          await answer.promise;
        }),
      );
      const services = await createPageServices();

      renderWithProviders(<Page />, services);
      await asked.promise;
      expect(services.live.projectKeys).toStrictEqual([]);
      answer.resolve(undefined);
      await vi.waitFor(() => {
        expect(services.live.projectKeys).toStrictEqual(watched);
      });
    },
  );
});
