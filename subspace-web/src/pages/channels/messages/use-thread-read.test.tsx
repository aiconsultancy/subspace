import { describe, expect, it } from "vitest";

import { readRecordFor } from "@/integrations/chat/read-record.ts";
import { people } from "@/mocks/fixtures/people.ts";
import { chatLine } from "@/test/chat-line.ts";
import { openConversation } from "@/test/chat.ts";
import { showConversation } from "@/test/show-conversation.tsx";
import { setTab } from "@/test/tab.ts";

import { useThreadRead } from "./use-thread-read.ts";

import type { Conversation } from "./conversation.ts";

const reply = (id: string, time: number, from = "rui") =>
  chatLine({ id, time, replyTo: "question", from });

const replies = [
  reply("first", 1),
  reply("answer", 2, "example-moss"),
  reply("second", 3),
];

function Thread(place: Conversation) {
  useThreadRead(place, replies);

  return <p>Thread</p>;
}

describe("noting what was seen of a thread", () => {
  it("happens while the thread is open and the tab is shown, but not for officers", async () => {
    setTab("hidden");

    const opened = await openConversation();

    const { services } = await showConversation(
      opened,
      ({ fleet, channel, chat, view }) => (
        <Thread fleet={fleet} channel={channel} chat={chat} view={view} />
      ),
    );

    const record = readRecordFor(services, people.ada.id);

    record.start([{ ...opened.read(), since: 0 }]);
    expect(record.get(opened.read())?.seen.size).toBe(0);

    setTab("visible");
    expect(record.get(opened.read())?.seen).toStrictEqual(
      new Map([
        ["first", 1],
        ["second", 3],
      ]),
    );
    opened.chat.close();
  });
});
