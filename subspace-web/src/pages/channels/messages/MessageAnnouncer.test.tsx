import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { chatLine } from "@/test/chat-line.ts";

import { readChannelRows } from "./channel-rows.ts";
import { MessageAnnouncer } from "./MessageAnnouncer.tsx";

import type { ChatLine } from "@/lib/irc/model.ts";

const announcer = (...lines: readonly ChatLine[]) => (
  <MessageAnnouncer
    officers={[
      {
        nick: "example-rowan",
        name: "Rowan",
        rank: "Rear admiral",
        available: true,
      },
    ]}
    rows={readChannelRows(lines, { isWhole: true, unread: null }).rows}
  />
);

const held = chatLine({ id: "1", time: 1000, text: "Good morning" });

/** So many messages after the one that was there. */
const more = (count: number, line: Partial<ChatLine> = {}) =>
  Array.from({ length: count }, (_, index) =>
    chatLine({
      id: `${index + 2}`,
      time: 2000 + index,
      text: `News ${index + 1}`,
      ...line,
    }),
  );

describe("MessageAnnouncer", () => {
  it("says nothing of what was there, nor of older messages", () => {
    const { rerender } = render(announcer(held));

    rerender(announcer(chatLine({ id: "0", time: 500 }), held));

    expect(screen.getByRole("status")).toHaveTextContent(/^$/u);
  });

  it("reads out a few new messages", () => {
    const { rerender } = render(announcer(held));

    rerender(announcer(held, ...more(2)));

    expect(screen.getByRole("status")).toHaveTextContent(
      "Rowan: News 1 Rowan: News 2",
    );
  });

  it("counts more than three", () => {
    const { rerender } = render(announcer(held));

    rerender(announcer(held, ...more(4)));

    expect(screen.getByRole("status")).toHaveTextContent("4 new messages");
  });

  it("leaves out the reader's own messages and replies in threads", () => {
    const { rerender } = render(announcer(held));

    rerender(
      announcer(
        held,
        ...more(1, { own: true }),
        chatLine({ id: "9", time: 9000, replyTo: "1", text: "Reply" }),
      ),
    );

    expect(screen.getByRole("status")).toHaveTextContent(/^$/u);
  });
});
