import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChannelView } from "@/integrations/chat/use-chats.ts";
import { openConversation } from "@/test/chat.ts";
import { setListHeight } from "@/test/list-size.ts";
import { setTab } from "@/test/tab.ts";

import { useMarkRead } from "./use-mark-read.ts";

import type { OpenedConversation } from "@/test/chat.ts";

const closers: (() => void)[] = [];

/** Starbase with one message, which nobody has read. */
async function openStarbase() {
  const opened = await openConversation();

  opened.say("rui", "Good morning");
  await vi.waitFor(() => {
    expect(opened.read().view.unread).toBe(1);
  });
  closers.push(() => {
    opened.chat.close();
  });

  return opened;
}

const ignore = () => null;

function List({
  opened: { chat, read },
  atNewest = true,
  covered = false,
  onUnseen = ignore,
}: {
  readonly opened: OpenedConversation;
  readonly atNewest?: boolean;
  readonly covered?: boolean;
  readonly onUnseen?: (isHere: boolean) => void;
}) {
  const list = useRef<HTMLUListElement>(null);

  useChannelView(chat, read().channel.name);
  useMarkRead(read(), list, { atNewest, onUnseen });

  return (
    <div style={{ visibility: covered ? "hidden" : "visible" }}>
      <ul ref={list} />
    </div>
  );
}

describe("marking a channel as read", () => {
  beforeEach(() => {
    setListHeight(600);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // The list reads the chat for as long as it is there.
    cleanup();

    for (const close of closers.splice(0)) close();
  });

  it("happens while the newest message is on screen", async () => {
    const opened = await openStarbase();
    const { say, read } = opened;

    render(<List opened={opened} />);
    expect(read().view.unread).toBe(0);
    act(() => {
      say("rui", "Anything new?");
    });
    await vi.waitFor(() => {
      expect(read().view).toMatchObject({
        unread: 0,
        lines: [{ text: "Good morning" }, { text: "Anything new?" }],
      });
    });
  });

  it("waits until the person is at the newest message", async () => {
    const opened = await openStarbase();
    const { rerender } = render(<List opened={opened} atNewest={false} />);

    expect(opened.read().view.unread).toBe(1);
    rerender(<List opened={opened} />);
    expect(opened.read().view.unread).toBe(0);
  });

  it("waits until nothing covers the channel, also when the window grew", async () => {
    const opened = await openStarbase();
    const { container } = render(<List opened={opened} covered />);

    expect(opened.read().view.unread).toBe(1);
    // As a container query shows it: the page's style changes, and no render.
    container.querySelector("div")?.style.setProperty("visibility", "visible");
    act(() => {
      globalThis.dispatchEvent(new Event("resize"));
    });
    expect(opened.read().view.unread).toBe(0);
  });

  it("waits until the tab is shown", async () => {
    setTab("hidden");

    const opened = await openStarbase();

    render(<List opened={opened} />);
    expect(opened.read().view.unread).toBe(1);
    setTab("visible");
    expect(opened.read().view.unread).toBe(0);
  });

  it("tells of messages that came unseen, and of none that the person saw arrive", async () => {
    const opened = await openStarbase();
    const { say, read } = opened;
    const onUnseen = vi.fn<(isHere: boolean) => void>();

    const hear = async (text: string) => {
      act(() => {
        say("rui", text);
      });
      await vi.waitFor(() => {
        expect(read().view.lines.at(-1)?.text).toBe(text);
      });
    };

    const { rerender } = render(<List opened={opened} onUnseen={onUnseen} />);

    onUnseen.mockClear();
    await hear("Seen");
    expect(onUnseen).not.toHaveBeenCalled();

    setTab("hidden");
    await hear("Unseen");
    expect(onUnseen).toHaveBeenLastCalledWith(false);
    setTab("visible");

    rerender(<List opened={opened} onUnseen={onUnseen} atNewest={false} />);
    onUnseen.mockClear();
    await hear("Further down");
    expect(onUnseen).toHaveBeenLastCalledWith(true);
  });

  it("waits until the chat is connected again", async () => {
    const opened = await openStarbase();
    const { rerender } = render(<List opened={opened} atNewest={false} />);

    act(opened.cut);
    rerender(<List opened={opened} />);
    expect(opened.read().view.unread).toBe(1);
    opened.mend();
    act(opened.chat.checkNow);
    await vi.waitFor(() => {
      expect(opened.read().view.unread).toBe(0);
    });
  });
});
