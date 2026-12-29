import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { ships } from "@/mocks/fixtures/fleets.ts";
import {
  channelPath,
  findHeadline,
  main,
  openChannels,
} from "@/test/channels-page.ts";
import { forgetStatus } from "@/test/harbour-status.ts";

const findBox = async () =>
  screen.findByRole("textbox", { name: "Message #example-harbour" });

describe("from Status to Messages", () => {
  it("starts a question about the status, once, and never sends it", async () => {
    const user = userEvent.setup();
    const { container } = await openChannels(channelPath(ships.harbour));

    await findHeadline("The comment limit is holding under load");
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(main().getByRole("button", { name: "Ask Sable" }));

    const box = await findBox();

    expect(box).toHaveFocus();
    expect(box).toHaveDisplayValue(/^example-sable, about revision \d+: $/u);

    await user.clear(box);
    await user.type(box, "Something else");
    await user.click(main().getByRole("link", { name: "Status" }));
    await user.click(await main().findByRole("button", { name: "Ask Sable" }));

    await expect(findBox()).resolves.toHaveValue("Something else");
  });

  it("opens the messages of a channel without a status", async () => {
    const user = userEvent.setup();
    await forgetStatus();
    await openChannels(channelPath(ships.harbour));
    await findHeadline("Waiting for the first briefing");
    await user.click(main().getByRole("link", { name: "Open messages" }));

    await expect(findBox()).resolves.toBeVisible();
  });
});
