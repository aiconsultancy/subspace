import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { ships } from "@/mocks/fixtures/fleets.ts";
import {
  channelPath,
  failReads,
  findHeadline,
  main,
  openChannels,
} from "@/test/channels-page.ts";
import { server } from "@/test/msw-server.ts";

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

  it("offers to reload a history it could not read", async () => {
    failReads("channel-status");
    const user = userEvent.setup();
    await openChannels(`${channelPath(ships.beacon)}?tab=history`);

    const reload = await main().findByRole("button", {
      name: "Reload history",
    });

    expect(main().getByRole("alert")).toHaveTextContent("History unavailable.");
    server.resetHandlers();
    await user.click(reload);
    await main().findByRole("heading", { name: "A first version for PLAT-12" });
  });

  it("says when there is nothing earlier", async () => {
    await openChannels(`${channelPath(ships.compass)}?tab=history`);

    await expect(
      main().findByText("No earlier status available."),
    ).resolves.toBeVisible();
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
