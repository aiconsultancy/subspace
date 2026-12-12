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
  it("hides Project evidence everywhere when the capability is absent", async () => {
    const { body: me } = await call<Me>("/me");

    const readEvidence = vi.fn<() => Response>(() =>
      problem(404, "No evidence endpoint."),
    );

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
    );
    const { container, router } = await renderApp("/projects/PLAT");

    await screen.findByRole("link", { name: "View issues" });
    expect(
      screen.queryByRole("link", { name: "Project evidence" }),
    ).not.toBeInTheDocument();
    await act(async () =>
      router.navigate({ to: "/project-evidence", search: { project: "PLAT" } }),
    );
    await expect(
      screen.findByRole("heading", { name: "Page not found" }),
    ).resolves.toBeVisible();
    expect(readEvidence).not.toHaveBeenCalled();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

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
