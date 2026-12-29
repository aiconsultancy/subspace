import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { replyTag } from "@/lib/irc/read-line.ts";
import { chatServer } from "@/mocks/chat.ts";
import { exampleFleet, listedFleets, ships } from "@/mocks/fixtures/fleets.ts";
import { channelPath, main, openChannels } from "@/test/channels-page.ts";
import { server } from "@/test/msw-server.ts";

/** Says something in Beacon's channel, `ago` minutes ago, and returns its ID. */
const say = (nick: string, text: string, ago = 0, replyTo?: string) =>
  chatServer(exampleFleet.irc.host ?? "")?.say({
    channel: "#example-beacon",
    nick,
    command: "PRIVMSG",
    text,
    tags: replyTo === undefined ? {} : { [replyTag]: replyTo },
    time: Date.now() - ago * 60_000,
  }) ?? "";

/**
 * Opens Comms as `ada` on the chat servers, where she has asked something,
 * and then has Joe answer in a thread and Rui mention her.
 */
async function openComms() {
  server.use(
    http.post("*/api/v1/me/irc-credential", async ({ request }) => {
      const asked = await request.clone().text();

      const [password] = listedFleets()
        .filter(({ ircHost }) => asked.includes(ircHost ?? ""))
        .map(({ ircHost }) => chatServer(ircHost ?? "")?.issuePassword("ada"));

      return HttpResponse.json({
        account: "ada",
        password,
        expiresAt: "2099-01-01T00:00:00Z",
      });
    }),
  );

  const question = say("ada", "Which card was refused?", 9);
  const user = userEvent.setup();
  const opened = await openChannels("/channels/comms");

  await waitFor(() => {
    expect(main().getAllByText("Connected")).toHaveLength(2);
    expect(main().queryByText(/^Loading/u)).toBeNull();
  });

  const answer = say("joe", "The one that ends in 4242.", 2, question);

  const mention = say("rui", "@ada Can you sign the release plan?");

  await messages().findByRole("link", { name: /^Mention/u });

  return { user, answer, mention, ...opened };
}

const messages = () =>
  within(main().getByRole("list", { name: "Mentions and replies" }));

const shown = () => messages().queryAllByRole("link").length;

const press = async (role: "button" | "checkbox", name: string) => {
  await userEvent.click(main().getByRole(role, { name }));
};

describe("the messages in Comms", () => {
  it("shows mentions and replies, newest first", async () => {
    const { container, mention } = await openComms();

    expect(
      messages()
        .getAllByRole("link")
        .map((link) => link.textContent),
    ).toStrictEqual([
      expect.stringMatching(
        /^Mention, unread@ada Can you.*#example-beacon · rui/u,
      ),
      expect.stringMatching(
        /^Reply, unreadThe one that.*#example-beacon · joe/u,
      ),
    ]);
    expect(messages().getByRole("link", { name: /^Mention/u })).toHaveAttribute(
      "href",
      expect.stringContaining(`message=${mention}`),
    );
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("opens a thread at the reply, beside the channel, and both are then read", async () => {
    const { user, router, answer } = await openComms();

    await user.click(messages().getByRole("link", { name: /^Reply/u }));
    await waitFor(() => {
      expect(router.state.location.pathname).toBe(channelPath(ships.beacon));
    });
    expect(router.state.location.search).toMatchObject({
      tab: "messages",
      details: "thread",
      thread: answer,
    });
    await main().findByRole("link", { name: "Comms, 7 requests" });
  });

  it("shows a text without the codes and characters that nobody should see", async () => {
    await openComms();
    say("rui", "@ada \u0002Sign\u0002 the \u202Eplan");

    await expect(
      messages().findByText("@ada Sign the plan"),
    ).resolves.toBeVisible();
  });

  it("filters by kind, and by what is unread", async () => {
    await openComms();

    await press("button", "Replies");
    expect(shown()).toBe(1);
    expect(main().queryByRole("link", { name: /Urgent/u })).toBeNull();
    await press("button", "All");
    await press("checkbox", "Unread only");
    expect(shown()).toBe(2);
    await press("button", "Mark all read");
    expect(shown()).toBe(0);
    await press("checkbox", "Unread only");
    expect(shown()).toBe(2);
  });

  it("leaves other fleets unread when marking the selected initiative read", async () => {
    const { user } = await openComms();
    await user.click(
      await screen.findByRole("button", { name: "Mobile client" }),
    );
    await main().findByRole("link", { name: "Comms, 4 requests" });
    expect(shown()).toBe(0);
    await press("button", "Mark all read");

    for (let index = 0; index < 101; index += 1)
      say("rui", `Release plan update ${String(index)}`);
    await user.click(screen.getByRole("button", { name: "All initiatives" }));
    await messages().findByRole("link", { name: /^Mention, unread/u });
    expect(shown()).toBe(2);
  });

  it("marks all messages as read, but not the channel they are in", async () => {
    await openComms();

    await press("button", "Mentions");
    await press("checkbox", "Unread only");
    await press("button", "Mark all read");
    expect(main().getByText("Nothing here.")).toBeVisible();

    const markAll = main().getByRole("button", { name: "Mark all read" });

    expect(markAll).toHaveFocus();
    expect(markAll).toHaveAttribute("aria-disabled", "true");
    expect(
      main().getByRole("link", { name: "Beacon, unread, 2 requests" }),
    ).toBeVisible();
  });
});

describe("what Comms does not know", () => {
  it("is said, and never that there is nothing, while a fleet is unreachable", async () => {
    server.use(
      http.post("*/api/v1/me/irc-credential", () =>
        HttpResponse.json({ status: 503 }, { status: 503 }),
      ),
    );

    await openChannels("/channels/comms");
    await main().findByText("Reconnecting to Example fleet");
    expect(main().getAllByText("Reconnecting")).toHaveLength(2);
    await press("button", "Mentions");
    expect(main().queryByText("Nothing here.")).toBeNull();
  });

  it("is what only the desktop app shows of a fleet without a web address", async () => {
    server.use(
      http.get("*/api/v1/fleets", () =>
        HttpResponse.json({
          items: listedFleets().map((fleet) => ({
            ...fleet,
            irc: { ...fleet.irc, websocketUrl: null },
          })),
          nextCursor: null,
        }),
      ),
    );

    await openChannels("/channels/comms");
    await main().findByText(/^Example fleet has no web chat address\./u);
    expect(main().getAllByText("Desktop only")).toHaveLength(2);
    await press("button", "Mentions");
    expect(main().getByText("Nothing here.")).toBeVisible();
  });
});
