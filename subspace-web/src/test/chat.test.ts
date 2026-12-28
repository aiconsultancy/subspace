import { describe, expect, it, vi } from "vitest";

import { openConversation } from "./chat.ts";

describe("a conversation for tests", () => {
  it("holds what was said, and follows what is said", async () => {
    const { chat, read, say } = await openConversation([
      { nick: "example-rowan", text: "Good morning", time: Date.now() - 1000 },
    ]);

    say("example-rowan", "Anything new?");
    await vi.waitFor(() => {
      expect(read().view.lines.map(({ text }) => text)).toStrictEqual([
        "Good morning",
        "Anything new?",
      ]);
    });
    await expect(chat.send(read().channel.name, "Yes")).resolves.toStrictEqual({
      status: "sent",
    });

    expect(read().view.lines.at(-1)).toMatchObject({ own: true, text: "Yes" });
    chat.close();
  });
});
