import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";

import { chatServer } from "@/mocks/chat.ts";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { channelPath, main, openChannels } from "@/test/channels-page.ts";
import { sizeLists } from "@/test/list-size.ts";
import { server as api } from "@/test/msw-server.ts";

const channel = `#${exampleFleet.slug}-starbase`;
const messages = `${channelPath("starbase")}?tab=messages`;
const server = () => chatServer(exampleFleet.irc.host ?? "");

const say = (text: string) =>
  server()?.say({
    channel,
    nick: "example-rowan",
    command: "PRIVMSG",
    text,
    tags: {},
    time: Date.now(),
  }) ?? "";

const findPanel = async () =>
  main().findByRole("complementary", { name: "Channel details" });

const findToggle = async () =>
  main().findByRole("link", { name: "Channel details" });

describe("the panel beside a channel", () => {
  it("shows who is here and who is away, with their rank", async () => {
    server()?.setAway("example-moss", true);

    const user = userEvent.setup();
    const { container } = await openChannels(messages);

    await user.click(await findToggle());

    const panel = within(await findPanel());

    // The avatar's two letters come before the name.
    await waitFor(() => {
      expect(
        panel
          .getAllByRole("listitem")
          .map(({ textContent }) => textContent.slice(2)),
      ).toStrictEqual([
        "ada",
        "RowanRear admiral",
        "PerseusCaptain",
        "JunoCaptain",
        "SableCaptain",
        "MossCaptain",
      ]);
    });
    // Over a narrow screen it is all there is under the page's own heading.
    expect(
      panel
        .getAllByRole("heading")
        .map(({ tagName, textContent }) => [tagName, textContent]),
    ).toStrictEqual([
      ["H2", "Channel details"],
      ["H3", "Here now"],
      ["H3", "Away"],
    ]);
    expect(panel.queryByRole("link", { name: "Thread" })).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("takes the focus when it opens, and gives it back when it closes", async () => {
    const user = userEvent.setup();

    await openChannels(messages);
    await user.click(await findToggle());
    await expect(findPanel()).resolves.toHaveFocus();

    await user.keyboard("{Escape}");
    expect(main().queryByRole("complementary")).toBeNull();
    await expect(findToggle()).resolves.toHaveFocus();

    await user.click(await findToggle());
    await user.click(main().getByRole("link", { name: "Close details" }));
    expect(main().queryByRole("complementary")).toBeNull();
    await expect(findToggle()).resolves.toHaveFocus();
  });

  it("goes between a thread and the people, and back to the thread", async () => {
    const user = userEvent.setup();
    const id = say("Shall we begin?");
    await openChannels(`${messages}&details=thread&thread=${id}`);

    const panel = within(await findPanel());

    await expect(panel.findByText(/Shall we begin\?/u)).resolves.toBeVisible();
    await user.click(panel.getByRole("link", { name: "People" }));
    await expect(
      panel.findByRole("heading", { name: "Here now" }),
    ).resolves.toBeVisible();
    await user.click(panel.getByRole("link", { name: "Thread" }));
    expect(panel.getByRole("link", { name: "Thread" })).toHaveAttribute(
      "aria-current",
      "page",
    );
  });

  it("lets a read-only member inspect a request before the first reply", async () => {
    sizeLists();
    api.use(
      http.get("*/api/v1/me/fleets", () =>
        HttpResponse.json({
          items: [
            {
              id: exampleFleet.id,
              name: exampleFleet.name,
              role: "admiral",
              canMessage: false,
            },
          ],
        }),
      ),
    );

    const user = userEvent.setup();

    await openChannels(messages);
    await findToggle();

    const id = say("@example-perseus, is the build ready?");

    server()?.say({
      channel,
      nick: "example-perseus",
      command: "NOTICE",
      text: "accepted",
      tags: { "+draft/reply": id, "+stargate/progress": "accepted" },
      time: Date.now(),
    });

    const request = await main().findByRole("link", { name: /View request/u });
    request.focus();
    server()?.say({
      channel,
      nick: "example-perseus",
      command: "PRIVMSG",
      text: "Ready",
      tags: { "+draft/reply": id },
      time: Date.now(),
    });
    await waitFor(() => expect(request).toHaveAccessibleName(/1 reply/u));
    expect(request).toHaveFocus();
    await user.click(request);

    const panel = within(await findPanel());

    await expect(
      panel.findByRole("heading", { name: "Status" }),
    ).resolves.toBeVisible();
    expect(panel.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("is ready to write in after Reply, and not when it opens again", async () => {
    sizeLists();

    const user = userEvent.setup();
    const { router } = await openChannels(messages);

    await findToggle();

    const id = say("Shall we begin?");

    await user.click(
      await main().findByRole("link", { name: "Reply to Rowan" }),
    );

    const box = await screen.findByRole("textbox", {
      name: "Reply in the thread",
    });

    expect(box).toHaveFocus();
    await user.type(box, "Yes");
    await user.keyboard("{Escape}");
    await router.navigate({
      to: ".",
      search: { tab: "messages", details: "thread", thread: id },
    });
    await expect(findPanel()).resolves.toHaveFocus();
    expect(
      screen.getByRole("textbox", { name: "Reply in the thread" }),
    ).toHaveValue("Yes");
  });
});
