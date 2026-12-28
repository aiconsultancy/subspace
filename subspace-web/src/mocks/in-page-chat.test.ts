import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";

import { openConversation, reader } from "@/test/chat.ts";

import { refuseMessage } from "./in-page-chat.ts";
import { readOnlySentence } from "./read-only.ts";

const starbase = "#example-starbase";

const openDemoChat = async () =>
  openConversation([{ nick: "rui", text: "Signed.", time: Date.now() }], {
    refuse: refuseMessage,
  });

describe("the demo's chat", () => {
  it.each(["On it.", "On it.\nBoth of them."])(
    "refuses a message, and says why: %j",
    async (text) => {
      const shown = vi.spyOn(toast, "error");
      const { chat, read } = await openDemoChat();

      await expect(chat.send(starbase, text)).resolves.toStrictEqual({
        status: "refused",
        reason: readOnlySentence,
      });
      expect(read().view.lines.map(({ from }) => from)).toStrictEqual(["rui"]);
      // The page shows the reason beside the message.
      expect(shown).not.toHaveBeenCalled();
      chat.close();
    },
  );

  it("refuses a reaction with a toast, because the app does not wait for its answer", async () => {
    const shown = vi.spyOn(toast, "error");
    const { chat, read } = await openDemoChat();

    chat.react(starbase, String(read().view.lines[0]?.id), "👍", true);

    expect(shown).toHaveBeenCalledExactlyOnceWith(readOnlySentence);
    expect(read().view.reactions.size).toBe(0);
    chat.close();
  });

  it("tells nobody that a visitor is typing, and does not mention it", async () => {
    const shown = vi.spyOn(toast, "error");
    const { chat, server } = await openDemoChat();
    const heard: string[] = [];
    const other = server.connect((line) => heard.push(line));

    other.receive("AUTHENTICATE PLAIN");
    other.receive(
      `AUTHENTICATE ${btoa(`\0rui\0${server.issuePassword("rui")}`)}`,
    );
    other.receive(`JOIN ${starbase}`);
    chat.setTyping(starbase, "active");

    expect(heard.join("\n")).toContain(`JOIN ${starbase}`);
    expect(heard.join("\n")).not.toContain(`${reader}!${reader}`);
    expect(shown).not.toHaveBeenCalled();
    chat.close();
  });
});
