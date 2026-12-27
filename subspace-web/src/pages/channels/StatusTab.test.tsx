import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import {
  channelPath,
  failReads,
  findHeadline,
  main,
  openChannels,
} from "@/test/channels-page.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

import type { Services } from "@/app/services.ts";

const statusesPath = `/api/v1/fleets/${exampleFleet.id}/channel-statuses`;

async function refreshStatuses({ queryClient }: Services) {
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: channelKeys.allStatuses });
  });
}

describe("Status", () => {
  it("leads with the request, then the officer's words", async () => {
    await openChannels(channelPath(ships.beacon));
    await findHeadline("Rotate agent API tokens every 30 days");

    expect(main().getByText("Your decision · D-00042-PLAT")).toBeVisible();
    expect(main().getByText("Captain")).toBeVisible();
    expect(
      main().getByText(
        "The token work is in review and needs one choice from you.",
      ),
    ).toBeVisible();
    expect(main().getByRole("link", { name: "View decision" })).toHaveAttribute(
      "href",
      "/decisions/D-00042-PLAT",
    );
    expect(main().getByRole("link", { name: "View Starbase" })).toHaveAttribute(
      "href",
      channelPath("starbase"),
    );
  });

  it("opens a pull request on GitHub from its reference", async () => {
    await openChannels(channelPath("starbase"));

    const link = await main().findByRole("link", { name: "View pull request" });

    expect(link).toHaveAttribute(
      "href",
      "https://github.com/marsh/tracker/pull/43",
    );
    expect(main().getByText("2 requests", { selector: "p" })).toBeVisible();
    expect(main().getByRole("link", { name: "View decision" })).toBeVisible();
  });

  it("folds more than three requests, and offers no reply to a question in the channel", async () => {
    const user = userEvent.setup();
    await openChannels(`/channels/${trainingFleet.id}/${ships.skiff}`);
    await findHeadline("Approve a larger offline store for the prototype");

    expect(main().queryByText("Send queued comments oldest first?")).toBeNull();
    await user.click(main().getByRole("button", { name: "View all (4)" }));
    expect(
      main().getByRole("heading", {
        name: "Send queued comments oldest first?",
      }),
    ).toBeVisible();
    expect(
      main().getAllByRole("link", { name: /^View (?:issue|decision)$/u }),
    ).toHaveLength(3);
    expect(main().queryByRole("button", { name: /Reply/u })).toBeNull();

    await user.click(main().getByRole("button", { name: "Show fewer" }));
    expect(main().queryByText("Send queued comments oldest first?")).toBeNull();
  });

  it("says nothing is needed only when the status is current", async () => {
    await openChannels(channelPath(ships.harbour));
    await findHeadline("The comment limit is holding under load");
    expect(main().getByText("Nothing needed from you")).toBeVisible();
  });

  it("marks a late status overdue", async () => {
    await openChannels(channelPath(ships.compass));
    await findHeadline("Search is waiting for the new index");
    expect(main().getByText("Status overdue")).toBeVisible();
  });

  it("says when an officer has not written", async () => {
    const user = userEvent.setup();
    await openChannels(channelPath(ships.anvil));
    await findHeadline("No status yet");
    expect(main().getByText(/^Moss has not posted a status/u)).toBeVisible();

    await user.click(main().getByRole("link", { name: "Open messages" }));
    await findHeadline("Messages open in the desktop app");
  });

  it("keeps the last status unverified while refreshes fail, then drops it", async () => {
    const { services } = await openChannels(channelPath(ships.harbour));
    await findHeadline("The comment limit is holding under load");

    failReads("channel-statuses");
    await refreshStatuses(services);
    await main().findByText("Status unverified");
    expect(main().queryByText("Nothing needed from you")).toBeNull();
    await findHeadline("The comment limit is holding under load");

    const key = channelKeys.statuses(exampleFleet.id);

    act(() => {
      services.queryClient.setQueryData(key, (data: unknown) => data, {
        updatedAt: Date.now() - 11 * 60_000,
      });
    });
    await refreshStatuses(services);
    await main().findByRole("alert");
    expect(
      main().queryByText("The comment limit is holding under load"),
    ).toBeNull();

    server.resetHandlers();
    const user = userEvent.setup();
    await user.click(main().getByRole("button", { name: "Try again" }));
    await findHeadline("The comment limit is holding under load");
  });

  it("refreshes at once on a live change, with one read per fleet", async () => {
    const count = countRequests(server.events, statusesPath);
    const { live } = await renderLive(channelPath(ships.beacon));
    await screen.findByRole("main");
    await findHeadline("Rotate agent API tokens every 30 days");
    expect(count()).toBe(1);

    act(() => {
      live.decisionChanged();
    });
    await waitFor(() => {
      expect(count()).toBe(2);
    });
  });
});
