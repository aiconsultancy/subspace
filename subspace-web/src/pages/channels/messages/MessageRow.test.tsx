import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { reactTag, replyTag } from "@/lib/irc/read-line.ts";
import { openConversation, reader } from "@/test/chat.ts";
import { showConversation } from "@/test/show-conversation.tsx";

import { MessageRow } from "./MessageRow.tsx";

import type { OpenedConversation } from "@/test/chat.ts";

const user = userEvent.setup();

/** Shows the first message of a conversation. */
async function show(opened: OpenedConversation, continues = false) {
  await showConversation(opened, (conversation) =>
    conversation.view.lines
      .slice(0, 1)
      .map((line) => (
        <MessageRow
          key={line.id}
          conversation={conversation}
          line={line}
          continues={continues}
        />
      )),
  );

  return within(await screen.findByRole("article"));
}

const message = { nick: "example-rowan", text: "Good morning", time: 1000 };

const reaction = (emoji: string, nick = "example-moss") =>
  ({
    nick,
    text: "",
    time: 2000,
    command: "TAGMSG",
    tags: { [replyTag]: "message-1", [reactTag]: emoji },
  }) as const;

describe("MessageRow", () => {
  it("says who wrote it, and has no accessibility violations", async () => {
    const opened = await openConversation([
      { ...message, text: "See PLAT-1\n```\nlong line\n```" },
      reaction("🎉"),
      { ...message, text: "Me too", tags: { [replyTag]: "message-1" } },
    ]);

    const row = await show(opened);

    expect(row.getByText("Rowan")).toBeVisible();
    expect(row.getByText("Rear admiral")).toBeVisible();
    await expect(
      row.findByRole("link", { name: /PLAT-1/u }),
    ).resolves.toBeVisible();
    await expect(axe(document.body)).resolves.toHaveNoViolations();
    opened.chat.close();
  });

  it("links addresses, and the channels that this page can open", async () => {
    const opened = await openConversation([
      {
        ...message,
        text: "**https://example.com/a**, #example-beacon and #elsewhere",
      },
    ]);

    const row = await show(opened);

    expect(
      row.getByRole("link", { name: "https://example.com/a" }),
    ).toHaveAttribute("rel", "noopener noreferrer");
    expect(row.getByRole("link", { name: "#example-beacon" })).toBeVisible();
    expect(
      row.queryByRole("link", { name: "#elsewhere" }),
    ).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("shows a pull request the reader can see as its tile", async () => {
    const opened = await openConversation([
      {
        ...message,
        text: "https://github.com/marsh/tracker/pull/43 and https://github.com/marsh/tracker/pull/99",
      },
    ]);

    const row = await show(opened);

    await expect(
      row.findByRole("link", { name: /marsh\/tracker#43/u }),
    ).resolves.toBeVisible();
    expect(
      row.getByRole("link", {
        name: "https://github.com/marsh/tracker/pull/99",
      }),
    ).toBeVisible();
    opened.chat.close();
  });

  it("still names the author of a message under a shared heading", async () => {
    const opened = await openConversation([message]);
    const row = await show(opened, true);

    expect(row.queryByText("Rowan")).not.toBeInTheDocument();
    expect(
      screen.getByRole("article", { name: "Message from Rowan" }),
    ).toBeVisible();
    opened.chat.close();
  });

  it("gives a thumbs up and takes it back", async () => {
    const opened = await openConversation([message]);
    const row = await show(opened);
    const action = row.getByRole("button", { name: "Thumbs up for Rowan" });

    await user.click(action);

    const pill = await row.findByRole("button", { name: `👍 from ${reader}` });

    expect(pill).toHaveAttribute("aria-pressed", "true");
    expect(action).toHaveAttribute("aria-pressed", "true");

    await user.click(pill);
    await waitFor(() => {
      expect(pill).not.toBeInTheDocument();
    });

    expect(screen.getByRole("article")).toHaveFocus();
    opened.chat.close();
  });

  it("joins in with someone's reaction, but not with a stop signal", async () => {
    const opened = await openConversation([
      message,
      reaction("🎉"),
      reaction("🛑"),
    ]);

    const row = await show(opened);

    await user.click(row.getByRole("button", { name: "🎉 from Moss" }));

    await expect(
      row.findByRole("button", { name: `🎉 from Moss and ${reader}` }),
    ).resolves.toBeVisible();
    expect(row.getByText("🛑")).toBeVisible();
    expect(row.queryByRole("button", { name: /🛑/u })).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("lets the reader take back their own stop signal", async () => {
    const opened = await openConversation([message, reaction("✋", reader)]);
    const row = await show(opened);

    await user.click(row.getByRole("button", { name: `✋ from ${reader}` }));
    await waitFor(() => {
      expect(row.queryByText("✋")).not.toBeInTheDocument();
    });

    opened.chat.close();
  });

  it("shows ten reactions and counts the others", async () => {
    const opened = await openConversation([
      message,
      ...[..."🍎🍐🍊🍋🍌🍉🍇🍓🍒🍑🍍🥝"].map((emoji) => reaction(emoji)),
    ]);

    const row = await show(opened);

    expect(row.getAllByRole("button", { name: /from Moss$/u })).toHaveLength(
      10,
    );
    expect(row.getByText("+2")).toBeVisible();
    opened.chat.close();
  });

  it("offers nothing to those who cannot message the officers", async () => {
    const opened = await openConversation([message, reaction("🎉")], {
      canMessage: false,
    });

    const row = await show(opened);

    expect(row.getByText("🎉")).toBeVisible();
    expect(row.queryByRole("button")).not.toBeInTheDocument();
    expect(row.queryByRole("link", { name: /Reply/u })).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("takes no reaction while there is no connection", async () => {
    const opened = await openConversation([message, reaction("🎉")]);
    const row = await show(opened);

    act(() => {
      opened.cut();
    });

    const react = vi.spyOn(opened.chat, "react");
    const pill = row.getByRole("button", { name: "🎉 from Moss" });

    await waitFor(() => {
      expect(pill).toHaveAttribute("aria-disabled", "true");
    });
    await user.click(pill);
    await user.click(row.getByRole("button", { name: "Thumbs up for Rowan" }));

    expect(react).not.toHaveBeenCalled();
    opened.chat.close();
  });
});
