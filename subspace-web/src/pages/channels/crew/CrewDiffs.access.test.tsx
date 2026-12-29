import { notifyManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { crewReads } from "@/integrations/fleets/read-keys.ts";
import { exampleFleet, ships } from "@/mocks/fixtures/fleets.ts";
import { problem } from "@/mocks/http.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

const rosterPath = `*/api/v1/fleets/${exampleFleet.id}/ships/beacon/checkouts`;

describe("Crew checkout access", () => {
  it.each([
    ["admin", `/channels/${exampleFleet.id}/${ships.beacon}`, "Crew diffs"],
    ["viewer", "/channels", "Beacon"],
  ] as const)(
    "keeps the %s roster hidden through an outage and restores it after a successful read",
    async (persona, path, trigger) => {
      const user = userEvent.setup();

      const { services } = await renderLive(path, { persona });

      await user.click(await screen.findByRole("button", { name: trigger }));

      const dialog = within(
        screen.getByRole("dialog", { name: /Crew diffs/u }),
      );

      await dialog.findByRole("button", { name: "View diff for Lynx, portal" });

      const refresh = async () => {
        await act(async () => {
          await services.queryClient.invalidateQueries({
            queryKey: crewReads,
            predicate: ({ queryKey }) => queryKey.includes("checkouts"),
          });
          const { promise, resolve } = Promise.withResolvers<void>();

          notifyManager.schedule(resolve);
          await promise;
        });
      };

      server.use(
        http.get(rosterPath, () =>
          problem(403, "This account cannot access the fleet service."),
        ),
      );
      await refresh();
      await dialog.findByRole("heading", { name: "Not allowed" });
      expect(
        dialog.queryByRole("button", { name: /^View diff for/u }),
      ).toBeNull();

      server.use(
        http.get(rosterPath, () =>
          problem(503, "Crew changes are unavailable."),
        ),
      );
      await refresh();
      expect(
        dialog.getByRole("heading", { name: "Not allowed" }),
      ).toBeVisible();
      expect(
        dialog.queryByRole("button", { name: /^View diff for/u }),
      ).toBeNull();
      expect(screen.queryByRole("button", { name: trigger })).toBeNull();

      await user.click(dialog.getByRole("button", { name: "Close" }));
      server.resetHandlers();
      await refresh();
      await user.click(await screen.findByRole("button", { name: trigger }));
      await expect(
        within(screen.getByRole("dialog", { name: /Crew diffs/u })).findByRole(
          "button",
          { name: "View diff for Lynx, tracker" },
        ),
      ).resolves.toBeVisible();
    },
  );
});
