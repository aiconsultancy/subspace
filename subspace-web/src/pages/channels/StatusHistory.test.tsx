import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ships } from "@/mocks/fixtures/fleets.ts";
import {
  channelPath,
  failReads,
  findHeadline,
  main,
  openChannels,
  refreshStatuses,
} from "@/test/channels-page.ts";
import {
  holdOlderRevisions,
  postStatus,
  withdrawStatus,
  withholdRecentRevisions,
} from "@/test/harbour-status.ts";
import { server } from "@/test/msw-server.ts";

import type { UserEvent } from "@testing-library/user-event";
import type { Services } from "@/app/services.ts";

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

describe("a status history behind the channel's current status", () => {
  const replaced = "The comment limit is holding under load";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Opens Harbour's history and waits for its first page. */
  async function openHistory() {
    const { services } = await openChannels(
      `${channelPath(ships.harbour)}?tab=history`,
    );

    const list = await main().findByRole("list", { name: "Earlier statuses" });

    return { services, list: within(list), user: userEvent.setup() };
  }

  /** The time after which a history that is behind is read again. */
  function letCatchUp() {
    act(() => {
      vi.advanceTimersByTime(5000);
    });
  }

  async function pressOlder(user: UserEvent) {
    await user.click(main().getByRole("button", { name: "Older revisions" }));
  }

  /** A new status arrives, but the history cannot be read again. */
  async function failToCatchUp(services: Services) {
    await postStatus();
    failReads("channel-status");
    await refreshStatuses(services);
    letCatchUp();
    await main().findByText(/the latest could not be read/u);

    server.resetHandlers();
    await postStatus();
  }

  it("keeps every loaded revision while it adds the replaced status", async () => {
    const { services, list, user } = await openHistory();
    await pressOlder(user);
    await list.findByRole("heading", { name: "Soak run 1 passed" });

    const { promise, resolve } = Promise.withResolvers<void>();
    await postStatus(promise);
    await refreshStatuses(services);
    letCatchUp();
    expect(main().queryByText("Loading status history…")).toBeNull();
    expect(list.getAllByRole("listitem")).toHaveLength(23);

    resolve();
    await list.findByRole("heading", { name: replaced });
    expect(list.getAllByRole("listitem")).toHaveLength(24);
  });

  it("tries again after a read that failed", async () => {
    const { services, list } = await openHistory();
    await failToCatchUp(services);

    letCatchUp();
    await expect(
      list.findByRole("heading", { name: replaced }),
    ).resolves.toBeVisible();
    expect(main().queryByText(/the latest could not be read/u)).toBeNull();
  });

  it("still catches up when older revisions load after a read that failed", async () => {
    const { services, list, user } = await openHistory();
    await failToCatchUp(services);

    await pressOlder(user);
    await list.findByRole("heading", { name: "Soak run 1 passed" });
    letCatchUp();
    await list.findByRole("heading", { name: replaced });
    expect(list.getAllByRole("listitem")).toHaveLength(24);
  });

  it("loads the older revisions asked for before it catches up", async () => {
    const { services, list, user } = await openHistory();
    const { promise, resolve } = Promise.withResolvers<void>();

    holdOlderRevisions(promise);
    await pressOlder(user);
    await postStatus();
    await refreshStatuses(services);
    letCatchUp();
    resolve();
    await list.findByRole("heading", { name: "Soak run 1 passed" });

    letCatchUp();
    await list.findByRole("heading", { name: replaced });
    expect(list.getAllByRole("listitem")).toHaveLength(24);
  });

  it("shows nothing earlier as soon as the status is withdrawn", async () => {
    const { services } = await openHistory();
    await withdrawStatus();
    failReads("channel-status");
    await refreshStatuses(services);

    expect(main().getByText("No earlier status available.")).toBeVisible();
    expect(main().queryByRole("list", { name: "Earlier statuses" })).toBeNull();
    expect(
      main().queryByRole("button", { name: "Older revisions" }),
    ).toBeNull();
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
