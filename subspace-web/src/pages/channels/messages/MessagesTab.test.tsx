import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openConversation } from "@/test/chat.ts";
import { sizeLists } from "@/test/list-size.ts";
import { showConversation } from "@/test/show-conversation.tsx";

import { MessagesTab } from "./MessagesTab.tsx";

const closers: (() => void)[] = [];

/** Opens a channel's messages, and loses and mends the connection by its notice. */
async function reconnect(options: { readonly canMessage: boolean }) {
  const opened = await openConversation(
    [{ nick: "rui", text: "Good morning", time: Date.now() - 1000 }],
    options,
  );

  closers.push(() => {
    opened.chat.close();
  });

  await showConversation(opened, (conversation) => (
    <MessagesTab
      fleet={conversation.fleet}
      channel={conversation.channel}
      conversation={conversation}
    />
  ));

  act(opened.cut);
  opened.mend();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => {
    expect(screen.queryByText("Reconnecting to Example fleet")).toBeNull();
  });
}

describe("the messages of a channel, once its connection is back", () => {
  beforeEach(sizeLists);

  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("give the focus of the notice to the message box", async () => {
    await reconnect({ canMessage: true });
    expect(
      screen.getByRole("textbox", { name: "Message #example-starbase" }),
    ).toHaveFocus();
  });

  it("take it themselves where the person can only read", async () => {
    await reconnect({ canMessage: false });
    expect(screen.getByRole("region", { name: "Messages" })).toHaveFocus();
  });
});
