import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueKeys } from "@/integrations/issues/keys.ts";
import { issueIdOf } from "@/mocks/fixtures/issues.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const designs = "*/api/v1/issues/:issue/documents";
const queryKey = issueKeys.designs(issueIdOf("PLAT-12"));

describe("Design availability on an issue", { timeout: 30_000 }, () => {
  it.each([403, 404])(
    "omits the optional gallery on a %i response",
    async (status) => {
      server.use(http.get(designs, () => new HttpResponse(null, { status })));

      const { services } = await renderApp("/issues/PLAT-12");

      await waitFor(() => {
        expect(services.queryClient.getQueryState(queryKey)?.status).toBe(
          "error",
        );
      });
      expect(
        screen.queryByRole("region", { name: "Design screenshots" }),
      ).toBeNull();
      expect(screen.getByRole("region", { name: "Description" })).toBeVisible();
    },
  );

  it("keeps a chosen revision through a denied refresh and recovery", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp("/issues/PLAT-12");

    await screen.findByRole("option", { name: "Revision 4" });
    await user.selectOptions(
      screen.getByRole("combobox", { name: "Design round" }),
      "4",
    );
    await screen.findByRole("button", { name: /^sessions-draft\.png,/u });
    server.use(
      http.get(designs, () => new HttpResponse(null, { status: 403 }), {
        once: true,
      }),
    );
    await act(async () => services.queryClient.invalidateQueries({ queryKey }));
    await screen.findByText("The design for revision 4 is unavailable.");
    expect(
      screen.queryByRole("list", { name: "Screenshots in this revision" }),
    ).toBeNull();
    await act(async () => services.queryClient.invalidateQueries({ queryKey }));
    await screen.findByRole("button", { name: /^sessions-draft\.png,/u });
    expect(screen.getByRole("combobox", { name: "Design round" })).toHaveValue(
      "4",
    );
  });
});
