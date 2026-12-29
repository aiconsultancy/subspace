import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { initiativeIds, people } from "@/mocks/fixtures/people.ts";
import {
  channelPath,
  findHeadline,
  main,
  openChannels,
} from "@/test/channels-page.ts";
import {
  addArchivedGrandchild,
  observeTrainingFleet,
} from "@/test/initiative-fleets.ts";
import { renderLive } from "@/test/live-transport.ts";
import { failReads } from "@/test/person-fleets.ts";

const scopeKey = `subspace.initiative.${people.ada.id}`;

describe("initiative scope in Channels", () => {
  it("refreshes descendant fleet links on reconnect without navigating", async () => {
    localStorage.setItem(scopeKey, initiativeIds.platform);
    const { live, services } = await renderLive("/channels/comms");
    await screen.findByRole("main");
    await waitFor(() => expect(services.live.getStatus()).toBe("live"));
    await main().findByRole("region", { name: "Example fleet" });
    expect(main().queryByRole("region", { name: "Training fleet" })).toBeNull();
    addArchivedGrandchild();
    act(() => live.reconnect());
    await main().findByRole("region", { name: "Training fleet" });
    expect(main().getByRole("region", { name: "Example fleet" })).toBeVisible();
  });

  it("includes every channel of a fleet linked only through an archived grandchild", async () => {
    localStorage.setItem(scopeKey, initiativeIds.platform);
    addArchivedGrandchild();
    const { container } = await openChannels("/channels/comms");

    const training = within(
      await main().findByRole("region", { name: "Training fleet" }),
    );

    for (const name of [/^starbase\b/u, /^command\b/u, /^Skiff\b/u])
      expect(training.getByRole("link", { name })).toBeVisible();
    expect(main().getByRole("region", { name: "Example fleet" })).toBeVisible();
    await screen.findByRole("button", { name: "Platform launch" });
    expect(
      screen.queryByRole("button", { name: "Payment reporting" }),
    ).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("keeps crew diffs in Comms when switching to an initiative with only an observed fleet", async () => {
    const user = userEvent.setup();
    addArchivedGrandchild();
    localStorage.setItem(
      `subspace.initiative.${people.rui.id}`,
      initiativeIds.platform,
    );
    await observeTrainingFleet();

    await renderLive("/channels/comms", { persona: "contributor" });
    await screen.findByRole("region", { name: "Example fleet" });
    await screen.findByRole("region", { name: "Training fleet crew" });
    expect(
      screen.queryByRole("region", { name: "Example fleet crew" }),
    ).toBeNull();
    expect(screen.queryByRole("region", { name: "Training fleet" })).toBeNull();

    await user.click(
      await screen.findByRole("button", { name: "Mobile client" }),
    );
    expect(screen.queryByRole("region", { name: "Example fleet" })).toBeNull();
    expect(screen.getByRole("heading", { name: "Comms" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Skiff" }));
    const dialog = within(screen.getByRole("dialog", { name: /Crew diffs/u }));
    await expect(
      dialog.findByText("No readable crew checkouts."),
    ).resolves.toBeVisible();
  });

  it("retries the saved initiative before showing an observer's crew diffs", async () => {
    const user = userEvent.setup();
    const reads = failReads("/initiatives");

    localStorage.setItem(
      `subspace.initiative.${people.noor.id}`,
      initiativeIds.platform,
    );
    await renderLive("/channels", { persona: "viewer" });

    await screen.findByRole("heading", {
      name: "This channel list did not load",
    });
    expect(
      main().queryByText("No crew checkouts in this initiative."),
    ).toBeNull();
    reads.recover();
    await user.click(main().getByRole("button", { name: "Try again" }));

    await expect(
      main().findByRole("region", { name: "Example fleet crew" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByRole("button", { name: "Platform launch" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  it("uses a legacy Channels bookmark only before a scope is saved", async () => {
    const { router } = await openChannels(
      `/channels?initiative=${initiativeIds.mobile}`,
    );

    await main().findByRole("region", { name: "Training fleet" });
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(
        `/channels/${trainingFleet.id}/starbase`,
      );
    });
    expect(router.state.location.search).toMatchObject({
      initiative: initiativeIds.mobile,
    });
    expect(main().queryByRole("region", { name: "Example fleet" })).toBeNull();
    expect(localStorage.getItem(scopeKey)).toBeNull();

    await userEvent.click(
      await screen.findByRole("button", { name: "All initiatives" }),
    );
    await main().findByRole("region", { name: "Example fleet" });
    expect(router.state.location.search).toMatchObject({
      initiative: initiativeIds.mobile,
    });
  });

  it("opens a cold channel link outside the saved scope without changing it", async () => {
    localStorage.setItem(scopeKey, initiativeIds.mobile);
    await openChannels(
      `${channelPath(ships.beacon)}?initiative=${initiativeIds.platform}`,
    );
    await findHeadline("Changing plan works, and waits for three answers.");
    await main().findByText("Outside Mobile client.");
    expect(
      main().getByRole("region", { name: "Training fleet" }),
    ).toBeVisible();
    expect(main().queryByRole("region", { name: "Example fleet" })).toBeNull();
    expect(localStorage.getItem(scopeKey)).toBe(initiativeIds.mobile);
  });
});
