import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { exampleFleet, ships } from "@/mocks/fixtures/fleets.ts";
import {
  channelPath,
  failReads,
  findHeadline,
  holdOlderRevisions,
  main,
  openChannels,
  postStatus,
  refreshStatuses,
  withholdRecentRevisions,
} from "@/test/channels-page.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";

const historyPath = `/api/v1/fleets/${exampleFleet.id}/channel-status`;

describe("Status history", () => {
  it("lists earlier revisions and loads older ones", async () => {
    const user = userEvent.setup();

    const { container } = await openChannels(
      `${channelPath(ships.harbour)}?tab=history`,
    );

    const list = await main().findByRole("list", { name: "Earlier statuses" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(20);
    expect(within(list).getAllByRole("listitem")[0]).toHaveTextContent(
      /^Sable · Captain · .* · Revision 23Soak run 23 passed/u,
    );
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(main().getByRole("button", { name: "Older revisions" }));
    await within(list).findByRole("heading", { name: "Soak run 1 passed" });
    expect(
      main().queryByRole("button", { name: "Older revisions" }),
    ).toBeNull();
  });

  it("says when older revisions did not load, and loads them on another try", async () => {
    const user = userEvent.setup();
    await openChannels(`${channelPath(ships.harbour)}?tab=history`);

    const older = await main().findByRole("button", {
      name: "Older revisions",
    });

    failReads("channel-status");
    await user.click(older);
    await expect(main().findByRole("alert")).resolves.toHaveTextContent(
      "Older revisions did not load. Try again.",
    );
    expect(main().queryByText(/the latest could not be read/u)).toBeNull();

    server.resetHandlers();
    await user.click(older);
    await main().findByRole("heading", { name: "Soak run 1 passed" });
    expect(main().queryByRole("alert")).toBeNull();
  });

  it("keeps every loaded revision while it adds the one a new status replaced", async () => {
    const user = userEvent.setup();

    const { services } = await openChannels(
      `${channelPath(ships.harbour)}?tab=history`,
    );

    const list = await main().findByRole("list", { name: "Earlier statuses" });
    await user.click(main().getByRole("button", { name: "Older revisions" }));
    await within(list).findByRole("heading", { name: "Soak run 1 passed" });

    const { promise, resolve } = Promise.withResolvers<void>();
    await postStatus(promise);
    const reads = countRequests(server.events, historyPath);
    await refreshStatuses(services);
    await waitFor(() => {
      expect(reads()).toBe(1);
    });
    expect(main().queryByText("Loading status history…")).toBeNull();
    expect(within(list).getAllByRole("listitem")).toHaveLength(23);

    resolve();
    await within(list).findByRole("heading", {
      name: "The comment limit is holding under load",
    });
    expect(within(list).getAllByRole("listitem")).toHaveLength(24);
  });

  it("does not miss a status posted while older revisions load", async () => {
    const user = userEvent.setup();

    const { services } = await openChannels(
      `${channelPath(ships.harbour)}?tab=history`,
    );

    const { promise, resolve } = Promise.withResolvers<void>();

    holdOlderRevisions(promise);
    await user.click(
      await main().findByRole("button", { name: "Older revisions" }),
    );
    await postStatus(Promise.resolve());
    const reads = countRequests(server.events, historyPath);
    await refreshStatuses(services);
    await waitFor(() => {
      expect(reads()).toBeGreaterThan(0);
    });
    resolve();
    await main().findByRole("heading", {
      name: "The comment limit is holding under load",
    });
  });

  it("offers another try at a history it could not read", async () => {
    failReads("channel-status");
    const user = userEvent.setup();
    await openChannels(`${channelPath(ships.beacon)}?tab=history`);

    await main().findByRole("heading", {
      name: "This status history did not load",
    });
    server.resetHandlers();
    await user.click(main().getByRole("button", { name: "Try again" }));

    await expect(
      main().findByRole("heading", { name: "A first version for PLAT-12" }),
    ).resolves.toBeVisible();
  });

  it("says when there is nothing earlier", async () => {
    await openChannels(`${channelPath(ships.compass)}?tab=history`);

    await expect(
      main().findByText("No earlier status available."),
    ).resolves.toBeVisible();
  });

  it("does not deny an earlier status that only an older page has", async () => {
    await withholdRecentRevisions();
    const user = userEvent.setup();
    await openChannels(`${channelPath(ships.harbour)}?tab=history`);

    const older = await main().findByRole("button", {
      name: "Older revisions",
    });

    expect(main().queryByText("No earlier status available.")).toBeNull();
    expect(main().queryByRole("list", { name: "Earlier statuses" })).toBeNull();
    await user.click(older);
    await main().findByRole("heading", { name: "Soak run 3 passed" });
  });
});

describe("a command channel", () => {
  it("has messages only", async () => {
    await openChannels(channelPath("command"));
    await findHeadline("Messages open in the desktop app");

    const views = within(
      screen.getByRole("navigation", { name: "Channel views" }),
    );

    expect(views.getAllByRole("link")).toHaveLength(1);
  });
});
