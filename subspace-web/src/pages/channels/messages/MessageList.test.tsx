import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { reactTag, replyTag } from "@/lib/irc/read-line.ts";
import { openConversation } from "@/test/chat.ts";
import {
  listEnd,
  scrollList,
  sizeLists,
  tellListHeight,
  tellRowHeight,
} from "@/test/list-size.ts";
import {
  messageOf,
  messages,
  minute,
  showMessageList,
  start,
} from "@/test/message-list.tsx";
import { setTab } from "@/test/tab.ts";

import type { OpenedConversation } from "@/test/chat.ts";

const user = userEvent.setup();
const queryJump = () => screen.queryByRole("button", { name: /Jump/u });

/** What the list shows from the line above the new messages on. */
function newRows() {
  const rows = screen
    .getAllByRole("listitem")
    .map(({ textContent }) => textContent);

  return rows.slice(rows.indexOf("New messages"));
}

/**
 * Moss says these things, and the list shows all that comes of it. React draws
 * the line above the new messages in a later task than the messages, so to wait
 * for the messages alone is not enough.
 */
async function hear(
  { say, read }: OpenedConversation,
  ...texts: readonly string[]
) {
  await act(async () => {
    // Before now, so that an answer comes after them.
    texts.forEach((text) => say("example-moss", text, { time: earlier() }));
  });
  expect(read().view.lines.at(-1)?.text).toBe(texts.at(-1));
}

const earlier = () => Date.now() - 1000;

describe("MessageList", () => {
  beforeEach(sizeLists);

  it("opens at the newest message, with only some of them drawn", async () => {
    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    expect(screen.getByText("Message 90")).toBeVisible();
    expect(screen.queryByText("Message 1")).not.toBeInTheDocument();
    expect(list.scrollTop).toBe(listEnd(list));
    opened.chat.close();
  });

  it("is at the newest message once the first ones have come", async () => {
    const opened = await openConversation();
    const list = await showMessageList(opened);

    expect(screen.getByRole("heading", { name: "No messages" })).toBeVisible();

    act(() => {
      messages(90).forEach(({ nick, text }) => opened.say(nick, text));
    });

    await expect(screen.findByText("Message 90")).resolves.toBeVisible();
    expect(list.scrollTop).toBe(listEnd(list));
    expect(queryJump()).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("has no accessibility violations", async () => {
    const opened = await openConversation([
      ...messages(2),
      {
        nick: "example-moss",
        text: "Lost",
        tags: { [replyTag]: "lost" },
        time: start,
      },
    ]);

    await showMessageList(opened, {
      view: { older: "failed", readUntil: start },
    });

    await expect(axe(document.body)).resolves.toHaveNoViolations();
    opened.chat.close();
  });

  it("counts what comes while the reader is further up", async () => {
    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    scrollList(list, 1000);
    act(() => {
      opened.say("example-moss", "A reply", {
        tags: { [replyTag]: "message-90" },
      });
      opened.say("example-moss", "In the channel");
    });

    const jump = await screen.findByRole("button", {
      name: "Jump to newest · 1 new",
    });

    expect(list.scrollTop).toBe(1000);

    await user.click(jump);

    expect(list.scrollTop).toBe(listEnd(list));
    expect(list).toHaveFocus();
    expect(queryJump()).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("follows new messages at the end, and tells of them", async () => {
    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    act(() => {
      opened.say("example-moss", "A reply", {
        tags: { [replyTag]: "message-90" },
      });
      opened.say("example-moss", "Something new");
    });

    // The thread's own panel tells of the reply.
    await expect(
      screen.findByText("Moss: Something new"),
    ).resolves.toBeVisible();
    expect(list.scrollTop).toBe(listEnd(list));
    expect(queryJump()).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("goes to what the reader has just written", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);

    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    scrollList(list, 1000);
    await act(async () => {
      await opened.chat.send("#example-starbase", "My answer");
    });

    await expect(screen.findByText("My answer")).resolves.toBeVisible();
    expect(list.scrollTop).toBe(listEnd(list));
    opened.chat.close();
  });

  it("stays where it is when the reader writes on another device", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(false);

    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    scrollList(list, 1000);
    await act(async () => {
      await opened.chat.send("#example-starbase", "My answer");
    });

    await vi.waitFor(() => {
      expect(opened.read().view.lines).toHaveLength(91);
    });
    expect(list.scrollTop).toBe(1000);
    opened.chat.close();
  });

  it("marks where the reader had stopped", async () => {
    const opened = await openConversation(messages(3));

    await showMessageList(opened, { view: { readUntil: start + minute } });

    expect(
      screen.getAllByRole("listitem").map(({ textContent }) => textContent),
    ).toStrictEqual([
      expect.stringContaining("Message 1"),
      expect.stringContaining("Message 2"),
      "New messages",
      expect.stringContaining("Message 3"),
    ]);
    opened.chat.close();
  });

  it("marks what came while the tab was hidden, until the reader answers", async () => {
    const opened = await openConversation(messages(3));

    await showMessageList(opened);
    setTab("hidden");
    await hear(opened, "First");
    await hear(opened, "Second");
    setTab("visible");

    expect(opened.read().view.unread).toBe(0);
    expect(newRows()).toStrictEqual([
      "New messages",
      expect.stringContaining("First"),
      expect.stringContaining("Second"),
    ]);

    await act(async () => {
      await opened.chat.send("#example-starbase", "Thank you");
    });

    expect(screen.queryByText("New messages")).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("stays at the newest message while the tab is hidden", async () => {
    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    setTab("hidden");
    await hear(opened, "First");
    await hear(opened, "Second");
    await hear(opened, "Third");
    setTab("visible");

    expect(list.scrollTop).toBe(listEnd(list));
    await hear(opened, "Fourth");
    expect(list.scrollTop).toBe(listEnd(list));
    expect(queryJump()).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("lets the reader scroll up a little, but goes on to a new message", async () => {
    // Lower than expected, which shows once a row is drawn.
    tellRowHeight(30);

    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    expect(list.scrollTop).toBe(listEnd(list));

    const high = listEnd(list);

    scrollList(list, high - 45);
    await waitFor(() => {
      expect(listEnd(list)).toBeLessThan(high);
    });
    expect(listEnd(list) - list.scrollTop).toBe(45);

    await hear(opened, "First");
    expect(list.scrollTop).toBe(listEnd(list));
    opened.chat.close();
  });

  it("keeps the reader as near to the end when the box below or the rows change their size", async () => {
    tellRowHeight(60);

    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);
    const fromEnd = () => listEnd(list) - list.scrollTop;

    tellListHeight(500);
    expect(fromEnd()).toBe(0);

    scrollList(list, listEnd(list) - 45);
    tellListHeight(400);
    expect(fromEnd()).toBe(45);
    tellListHeight(420);
    expect(fromEnd()).toBe(45);

    const before = list.scrollHeight;

    // A panel that opens makes the rows narrower, and so higher.
    tellRowHeight(90);
    expect(list.scrollHeight).toBeGreaterThan(before);
    expect(fromEnd()).toBe(45);
    opened.chat.close();
  });

  it("marks what came while the connection was lost", async () => {
    const opened = await openConversation(messages(3));

    await showMessageList(opened);
    act(opened.cut);
    opened.say("example-moss", "First");
    opened.say("example-moss", "Second");
    opened.mend();
    act(opened.chat.checkNow);

    // Drawn after the messages that it stands above.
    await expect(screen.findByText("New messages")).resolves.toBeVisible();
    expect(newRows()).toStrictEqual([
      "New messages",
      expect.stringContaining("First"),
      expect.stringContaining("Second"),
    ]);
    expect(opened.read().view.unread).toBe(0);
    opened.chat.close();
  });

  it("marks nothing of what the reader sees arrive", async () => {
    const opened = await openConversation(messages(3));

    await showMessageList(opened);
    await hear(opened, "First");
    await hear(opened, "Second");

    expect(screen.getByText("Second")).toBeVisible();
    expect(screen.queryByText("New messages")).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("marks what comes while the reader is further up, and leaves a mark that is there", async () => {
    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    scrollList(list, listEnd(list) - 200);
    await hear(opened, "First");
    expect(newRows()).toStrictEqual([
      "New messages",
      expect.stringContaining("First"),
    ]);

    scrollList(list, listEnd(list));
    expect(opened.read().view.unread).toBe(0);
    scrollList(list, listEnd(list) - 200);
    await hear(opened, "Second");
    expect(newRows()).toStrictEqual([
      "New messages",
      expect.stringContaining("First"),
      expect.stringContaining("Second"),
    ]);
    opened.chat.close();
  });

  it("says at the newest message that some did not load, with a way to ask again", async () => {
    const opened = await openConversation(messages(90));
    const loadOlder = vi.spyOn(opened.chat, "loadOlder");

    const list = await showMessageList(opened, {
      view: { older: "failed", missed: true },
    });

    expect(
      screen.getByText(
        /Some messages from while you were away did not load\./u,
      ),
    ).toBeVisible();
    expect(
      screen.queryByText(/Earlier messages did not load/u),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(loadOlder).toHaveBeenCalledWith("#example-starbase");
    expect(list).toHaveFocus();
    opened.chat.close();
  });

  it("lets Tab stop at one message and what is in it, and then leave the list", async () => {
    const opened = await openConversation(
      messages(40).flatMap(({ nick, time }, index) => {
        const answers = { [replyTag]: `message-${index * 3 + 1}` };

        return [
          { nick, time, text: `See https://example.com/${index + 1}` },
          { nick, time: time + 1, text: "Seen", tags: answers },
          {
            nick,
            time: time + 2,
            text: "",
            command: "TAGMSG" as const,
            tags: { ...answers, [reactTag]: "🎉" },
          },
        ];
      }),
    );

    const list = await showMessageList(opened);

    await user.tab();
    expect(list).toHaveFocus();
    await user.tab();

    const newest = messageOf("https://example.com/40");

    expect(newest).toHaveFocus();

    for (const [role, name] of [
      ["button", "Thumbs up for Rowan"],
      ["link", "Reply to Rowan"],
      ["link", "https://example.com/40"],
      ["button", /^🎉/u],
      ["link", /^1 reply/u],
    ] as const) {
      await user.tab();
      expect(within(newest).getByRole(role, { name })).toHaveFocus();
    }

    await user.tab();
    expect(list).not.toContainElement(document.activeElement as HTMLElement);
    opened.chat.close();
  });

  it("moves between messages with the arrow keys", async () => {
    const opened = await openConversation(messages(5));

    await showMessageList(opened);
    await user.tab();
    await user.tab();

    expect(messageOf("Message 5")).toHaveFocus();

    await user.keyboard("{ArrowDown}{ArrowUp}{ArrowUp}");

    expect(messageOf("Message 3")).toHaveFocus();

    await user.tab();

    expect(
      within(messageOf("Message 3")).getByRole("button", {
        name: "Thumbs up for Rowan",
      }),
    ).toHaveFocus();
    opened.chat.close();
  });

  it("goes to the next message also when the reader has scrolled far from it", async () => {
    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    act(() => {
      messageOf("Message 90").focus();
    });
    scrollList(list, 0);
    await user.keyboard("{ArrowUp}");
    expect(messageOf("Message 89")).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(messageOf("Message 88")).toHaveFocus();
    opened.chat.close();
  });

  it("keeps the focus in the list when the way to the newest goes", async () => {
    const opened = await openConversation(messages(90));
    const list = await showMessageList(opened);

    scrollList(list, 1000);
    act(() => {
      screen.getByRole("button", { name: "Jump to newest" }).focus();
    });
    scrollList(list, listEnd(list));

    expect(queryJump()).not.toBeInTheDocument();
    expect(list).toHaveFocus();
    opened.chat.close();
  });

  it("says why the reader is out of an empty channel, with a way back", async () => {
    const opened = await openConversation();
    const join = vi.spyOn(opened.chat, "join");

    await showMessageList(opened, {
      view: { refusal: "Cannot join channel (+i)", joined: false },
    });

    expect(
      screen.getByRole("heading", { name: "You are not in this channel" }),
    ).toBeVisible();
    expect(screen.getByText("Cannot join channel (+i)")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Join again" }));

    expect(join).toHaveBeenCalledWith("#example-starbase");
    opened.chat.close();
  });

  it("keeps the messages of a channel that the reader has left", async () => {
    const opened = await openConversation(messages(2));
    const join = vi.spyOn(opened.chat, "join");

    const list = await showMessageList(opened, {
      view: { refusal: "You left it on another device.", joined: false },
    });

    expect(
      screen.getByText(
        /You are not in this channel. You left it on another device./u,
      ),
    ).toBeVisible();
    expect(screen.getByText("Message 2")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Join again" }));

    expect(join).toHaveBeenCalledWith("#example-starbase");
    expect(list).toHaveFocus();
    opened.chat.close();
  });
});
