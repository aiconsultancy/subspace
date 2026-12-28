import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { replyTag } from "@/lib/irc/read-line.ts";
import { openConversation } from "@/test/chat.ts";
import {
  listEnd,
  scrollList,
  setListHeight,
  sizeLists,
} from "@/test/list-size.ts";
import {
  messages,
  minute,
  placeOf,
  showMessageList,
  start,
} from "@/test/message-list.tsx";

const user = userEvent.setup();

describe("useOlderMessages", () => {
  beforeEach(sizeLists);

  it("loads a page as the reader comes to its end, and keeps their place", async () => {
    const opened = await openConversation(messages(350));
    const loadOlder = vi.spyOn(opened.chat, "loadOlder");
    const list = await showMessageList(opened);

    expect(loadOlder).not.toHaveBeenCalled();

    scrollList(list, 200);

    const place = placeOf(list, "Message 255");

    await waitFor(() => {
      expect(opened.read().view.lines).toHaveLength(200);
    });

    expect(placeOf(list, "Message 255")).toBe(place);
    expect(loadOlder).toHaveBeenCalledTimes(1);
    opened.chat.close();
  });

  it("loads no second page when the first comes to a list that is open", async () => {
    const opened = await openConversation(messages(350), { isStarted: false });
    const loadOlder = vi.spyOn(opened.chat, "loadOlder");
    const list = await showMessageList(opened);

    act(() => {
      opened.chat.start();
    });

    await expect(screen.findByText("Message 350")).resolves.toBeVisible();
    expect(list.scrollTop).toBe(listEnd(list));
    expect(loadOlder).not.toHaveBeenCalled();
    opened.chat.close();
  });

  it("says where the messages end", async () => {
    const opened = await openConversation(messages(3));

    await showMessageList(opened);

    expect(screen.getByText("No earlier messages")).toBeVisible();
    opened.chat.close();
  });

  it("goes on to older pages when one brings nothing to see", async () => {
    const replies = messages(250, { tags: { [replyTag]: "message-1" } });

    const opened = await openConversation([
      ...messages(3),
      ...replies.map((reply, index) => ({
        ...reply,
        time: start + (10 + index) * minute,
      })),
    ]);

    await showMessageList(opened);

    await expect(screen.findByText("Message 3")).resolves.toBeVisible();
    expect(screen.getByRole("link", { name: /^250 replies/u })).toBeVisible();
    opened.chat.close();
  });

  it("asks for nothing while another screen hides it", async () => {
    setListHeight(0);

    const opened = await openConversation(messages(150));
    const loadOlder = vi.spyOn(opened.chat, "loadOlder");

    await showMessageList(opened);
    act(() => {
      opened.say("example-rowan", "One more");
    });
    await screen.findByText("Rowan: One more");

    expect(loadOlder).not.toHaveBeenCalled();
    opened.chat.close();
  });

  it("offers to ask again for messages that did not come", async () => {
    const opened = await openConversation(messages(3));
    const loadOlder = vi.spyOn(opened.chat, "loadOlder");
    const list = await showMessageList(opened, { view: { older: "failed" } });

    await user.click(screen.getByRole("button", { name: "Try again" }));

    expect(loadOlder).toHaveBeenCalledExactlyOnceWith("#example-starbase");
    expect(list).toHaveFocus();
    opened.chat.close();
  });
});
