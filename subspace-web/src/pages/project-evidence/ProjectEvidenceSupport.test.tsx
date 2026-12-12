import { act, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { projectEvidenceKeys } from "@/integrations/project-evidence/keys.ts";
import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const endpoint = "*/api/v1/projects/:reference/evidence";

function missingProject({ request }: { readonly request: Request }) {
  if (new URL(request.url).searchParams.get("limit") === "1") return;

  return problem(404, "Project not found.");
}

describe("Project evidence availability", () => {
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

  it("shows a missing project's error and keeps the feature available", async () => {
    server.use(http.get(endpoint, missingProject));
    await renderApp("/project-evidence?project=PLAT");

    const main = within(await screen.findByRole("main"));
    const work = within(screen.getByRole("list", { name: "Work" }));

    await expect(main.findByRole("alert")).resolves.toHaveTextContent(
      "Project not found",
    );
    expect(work.getByRole("link", { name: "Project evidence" })).toBeVisible();
  });
});
