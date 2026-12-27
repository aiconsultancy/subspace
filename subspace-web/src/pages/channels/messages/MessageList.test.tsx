import { act, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { replyTag } from "@/lib/irc/read-line.ts";
import { openConversation } from "@/test/chat.ts";
import { listEnd, scrollList, sizeLists } from "@/test/list-size.ts";
import {
  messageOf,
  messages,
  minute,
  showMessageList,
  start,
} from "@/test/message-list.tsx";

const user = userEvent.setup();
const queryJump = () => screen.queryByRole("button", { name: /Jump/u });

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
      opened.say("example-moss", "Something new");
    });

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
