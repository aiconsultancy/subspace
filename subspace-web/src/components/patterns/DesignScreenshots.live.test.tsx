import { screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { documentKeys } from "@/integrations/documents/keys.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { IssueDesign } from "@/integrations/issues/types.ts";

describe("Design screenshots on a live issue", () => {
  it(
    "refreshes only the issue's design history and follows the newest revision",
    { timeout: 30_000 },
    async () => {
      const { body: design } = await call<IssueDesign>("/documents/PLAT-DOC-4");
      const { live, services } = await renderLive("/issues/PLAT-12");
      const other = documentKeys.revisions("MOB-DOC-1");

      services.queryClient.setQueryData(other, []);
      await screen.findByRole("option", { name: "Revision 4" });
      await screen.findByRole("button", { name: /^sessions\.png,/u });
      await waitFor(() => {
        expect(live.watched()).toContain("PLAT");
      });

      // Two revisions arrived while the gallery was open. Only a fresh
      // history can add the intermediate revision to the picker.
      server.use(
        http.get("*/api/v1/issues/:issue/documents", () =>
          HttpResponse.json({
            items: [{ ...design, revision: 7 }],
            nextCursor: null,
          }),
        ),
        http.get("*/api/v1/documents/:document/revisions", () =>
          HttpResponse.json({
            items: [7, 6, 5, 4, 3, 2, 1].map((number) => ({ number })),
            nextCursor: null,
          }),
        ),
        http.get("*/api/v1/documents/:document/revisions/7", () =>
          HttpResponse.json({
            number: 7,
            content: "No images in this revision.",
          }),
        ),
      );
      live.change("PLAT", design.issueId, "PLAT-12");
      await screen.findByRole("option", { name: "Revision 6" });
      await screen.findByText(
        "No issue screenshots are embedded in this revision.",
      );
      expect(
        screen.getByRole("combobox", { name: "Design round" }),
      ).toHaveValue("7");
      expect(services.queryClient.getQueryState(other)?.isInvalidated).toBe(
        false,
      );
    },
  );
});
