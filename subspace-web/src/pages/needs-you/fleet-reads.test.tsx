import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import {
  askToMerge,
  askUrgently,
  asks,
  holdReads,
  mergeRow,
  refuse,
  statusesPath,
  urgentRow,
} from "@/test/fleet-requests.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { told } from "@/test/told.ts";

const staleNotice = /^Showing what was last read/u;

describe("reading fleet requests in Needs you", { timeout: 30_000 }, () => {
  beforeEach(() => {
    askToMerge();
    askUrgently();
  });

  it("waits for every fleet before it says that one did not load", async () => {
    refuse(statusesPath(exampleFleet.id), 500);
    const { release } = holdReads(statusesPath(trainingFleet.id));

    await renderApp("/");
    await screen.findByRole("link", { name: /^Decision ·/u });
    await screen.findAllByRole("link", { name: /^Awaiting access/u });
    await act(told);
    expect(screen.getByText("Loading what needs you")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();

    release();
    await expect(
      screen.findByText("Some fleet requests did not load."),
    ).resolves.toBeVisible();
  });

  it.each([
    ["the person's roles", "*/api/v1/me/fleets"],
    ["the fleets' names", "*/api/v1/fleets"],
  ])("says so when %s do not load, and tries again", async (_, path) => {
    const user = userEvent.setup();

    refuse(path, 500);
    await renderApp("/");
    await expect(
      screen.findByText("The fleet requests did not load."),
    ).resolves.toBeVisible();

    server.resetHandlers();
    askToMerge();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("link", { name: mergeRow }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    ["a fleet's", statusesPath(trainingFleet.id), "decisionChanged"],
    ["the roles'", "*/api/v1/me/fleets", "accessChanged"],
  ] as const)(
    "keeps the rows and says so when %s refresh fails",
    async (_, path, event) => {
      const { live } = await renderLive("/");

      await screen.findByRole("link", { name: mergeRow });
      await screen.findByRole("link", { name: urgentRow });
      await waitFor(() => {
        expect(live.watched()).toContain("PLAT");
      });
      expect(screen.queryByText(staleNotice)).toBeNull();

      refuse(path, 503);
      act(() => {
        live[event]();
      });

      await expect(screen.findByText(staleNotice)).resolves.toBeVisible();
      expect(screen.getByRole("link", { name: urgentRow })).toBeVisible();
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("drops a request that was answered elsewhere", async () => {
    const { live } = await renderLive("/");

    await screen.findByRole("link", { name: urgentRow });
    asks(trainingFleet.id, null, []);
    act(() => {
      live.decisionChanged();
    });

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: urgentRow })).toBeNull();
    });
    expect(screen.getByRole("link", { name: mergeRow })).toBeVisible();
  });
});
