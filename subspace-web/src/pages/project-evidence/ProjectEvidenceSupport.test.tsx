import { act, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";

import { problem } from "@/mocks/http.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

const endpoint = "*/api/v1/projects/:reference/evidence";

describe("Project evidence availability", () => {
  it.each(["/project-evidence?project=PLAT", "/projects/PLAT/evidence"])(
    "rejects %s before reading projects and hides links when the capability is absent",
    async (path) => {
      const { body: me } = await call<Me>("/me");

      const readEvidence = vi.fn<() => Response>(() =>
        problem(404, "No evidence endpoint."),
      );

      const readProjects = vi.fn<() => undefined>();

      server.use(
        http.get("*/api/v1/me", () =>
          HttpResponse.json({
            ...me,
            features: me.features.filter(
              (feature) => feature !== "projectEvidence",
            ),
          }),
        ),
        http.get(endpoint, readEvidence),
        http.get("*/api/v1/projects", readProjects),
      );

      const { container, router } = await renderApp(path);

      await screen.findByRole("heading", { name: "Page not found" });
      expect(router.state.matches.at(-1)?.status).toBe("notFound");
      expect(document.title).toBe("Page not found · Subspace");
      expect([
        ...readProjects.mock.calls,
        ...readEvidence.mock.calls,
      ]).toHaveLength(0);
      await expect(axe(container)).resolves.toHaveNoViolations();

      await act(async () =>
        router.navigate({
          to: "/projects/$projectKey",
          params: { projectKey: "PLAT" },
        }),
      );

      const tabs = within(
        await screen.findByRole("navigation", { name: "Platform API pages" }),
      );

      expect(
        tabs.queryByRole("link", { name: "Evidence" }),
      ).not.toBeInTheDocument();
    },
  );

  it.each([
    [403, "Project not found"],
    [404, "Project not found"],
    [500, /project evidence/iu],
  ] as const)(
    "keeps the capability enabled when the project read returns %i",
    async (status, message) => {
      const references: unknown[] = [];

      server.use(
        http.get(endpoint, ({ params }) => {
          references.push(params["reference"]);

          return problem(status, "The project is unavailable.");
        }),
      );
      await renderApp("/project-evidence?project=PLAT");

      const main = within(await screen.findByRole("main"));
      const work = within(screen.getByRole("list", { name: "Work" }));

      await expect(main.findByRole("alert")).resolves.toHaveTextContent(
        message,
      );
      expect(
        work.getByRole("link", { name: "Project evidence" }),
      ).toBeVisible();
      expect(references).toContain("PLAT");
      expect(references.every((reference) => reference === "PLAT")).toBe(true);
    },
  );
});
