import { act, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const endpoint = "*/api/v1/projects/:reference/evidence";

describe("Project evidence availability", () => {
  it.each([
    [
      "typed validation",
      () =>
        problem(400, "Invalid grouping.", {
          type: "urn:subspace:problem:invalid-request",
        }),
      true,
    ],
    ["untyped validation", () => problem(400, "Invalid grouping."), null],
    ["server failure", () => problem(500, "Try again."), null],
    ["network failure", () => HttpResponse.error(), null],
  ] as const)(
    "keeps the feature available after %s",
    async (_label, respond, cached) => {
      server.use(
        http.get(endpoint, ({ params, request }) => {
          expect(params["reference"]).toBe(
            "00000000-0000-0000-0000-000000000000",
          );
          expect(new URL(request.url).searchParams.get("groupBy")).toBe(
            "__probe__",
          );

          return respond();
        }),
      );
      const { services } = await renderApp("/projects/PLAT");
      const work = within(await screen.findByRole("list", { name: "Work" }));

      await expect(
        work.findByRole("link", { name: "Project evidence" }),
      ).resolves.toBeVisible();
      expect(
        services.queryClient.getQueryData(projectEvidenceKeys.support),
      ).toBe(cached);
    },
  );

  it.each([404, 405, 501])(
    "hides the page, menu item and overview action on an endpoint %i",
    async (status) => {
      server.use(http.get(endpoint, () => new HttpResponse(null, { status })));
      const { container, router, services } = await renderApp("/projects/PLAT");

      await screen.findByRole("link", { name: "View issues" });
      await waitFor(() => {
        expect(
          services.queryClient.getQueryData(projectEvidenceKeys.support),
        ).toBe(false);
      });
      expect(
        screen.queryByRole("link", { name: "Project evidence" }),
      ).not.toBeInTheDocument();
      await act(async () =>
        router.navigate({
          to: "/project-evidence",
          search: { project: "PLAT" },
        }),
      );
      expect(
        within(screen.getByRole("main")).queryByRole("combobox", {
          name: "Project",
        }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: "Project evidence" }),
      ).not.toBeInTheDocument();
      await expect(axe(container)).resolves.toHaveNoViolations();
    },
  );

  it.each([403, 404])(
    "shows the missing project state after a page read returns %i",
    async (status) => {
      server.use(
        http.get("*/api/v1/projects/PLAT/evidence", () =>
          problem(status, "The project is unavailable."),
        ),
      );
      const { services } = await renderApp("/project-evidence?project=PLAT");

      const main = within(await screen.findByRole("main"));
      const work = within(screen.getByRole("list", { name: "Work" }));

      await expect(main.findByRole("alert")).resolves.toHaveTextContent(
        "Project not found",
      );
      expect(
        work.getByRole("link", { name: "Project evidence" }),
      ).toBeVisible();
      expect(
        services.queryClient.getQueryData(projectEvidenceKeys.support),
      ).toBeNull();
    },
  );
});
