import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { replyTag } from "@/lib/irc/read-line.ts";
import { openConversation } from "@/test/chat.ts";
import { holdScrollEvents, sizeLists } from "@/test/list-size.ts";
import { messageOf, messages, showMessageList } from "@/test/message-list.tsx";
import { showConversation } from "@/test/show-conversation.tsx";

import { MessageList } from "./MessageList.tsx";

const user = userEvent.setup();

const reply = {
  nick: "example-moss",
  text: "I will",
  time: Date.now() - 1000,
  tags: { [replyTag]: "message-20" },
};

describe("useWantedMessage", () => {
  beforeEach(sizeLists);

  it("goes to the message in the address, however old", async () => {
    const opened = await openConversation(messages(350));

    await showMessageList(opened, { path: "/?message=message-20" });

    await waitFor(() => {
      expect(messageOf("Message 20")).toHaveFocus();
    });
    expect(
      screen.getByRole("button", { name: "Jump to newest" }),
    ).toBeVisible();
    opened.chat.close();
  });

  it("leaves the newest messages unread on the way to an older one", async () => {
    const opened = await openConversation(messages(90));

    opened.say("example-moss", "Newer");
    await waitFor(() => {
      expect(opened.read().view.unread).toBe(1);
    });
    holdScrollEvents();

    const { router } = await showConversation(
      opened,
      (conversation) => <MessageList conversation={conversation} />,
      "/?message=message-20",
    );

    await waitFor(() => {
      expect(router.state.location.href).toBe("/");
    });
    expect(messageOf("Message 20")).toHaveFocus();
    expect(opened.read().view.unread).toBe(1);
    opened.chat.close();
  });

  it("goes to the message that starts the thread of a reply", async () => {
    const opened = await openConversation([...messages(90), reply]);

    await showMessageList(opened, { path: "/?message=message-91" });

    await waitFor(() => {
      expect(messageOf("Message 20")).toHaveFocus();
    });
    opened.chat.close();
  });

  it("goes to a message further back from its replies", async () => {
    const opened = await openConversation([...messages(250), reply]);

    await showMessageList(opened);

    expect(screen.getByText(/Replies to an earlier message/u)).toBeVisible();

    await user.click(screen.getByRole("link", { name: "Go to the message" }));
    await waitFor(() => {
      expect(messageOf("Message 20")).toHaveFocus();
    });
    opened.chat.close();
  });

  it("loads nothing for a reply that its open thread shows", async () => {
    const opened = await openConversation([...messages(250), reply]);
    const loadOlder = vi.spyOn(opened.chat, "loadOlder");

    const { router } = await showConversation(
      opened,
      (conversation) => <MessageList conversation={conversation} />,
      "/?details=thread&message=message-251",
    );

    await waitFor(() => {
      expect(router.state.location.href).toBe("/?details=thread");
    });
    expect(loadOlder).not.toHaveBeenCalled();
    expect(screen.queryByText(/not found/u)).not.toBeInTheDocument();
    opened.chat.close();
  });

  it("says so in a status element that was there before", async () => {
    const opened = await openConversation(messages(3));

    const { router } = await showConversation(opened, (conversation) => (
      <MessageList conversation={conversation} />
    ));

    const [status] = screen.getAllByRole("status");

    expect(status).toBeEmptyDOMElement();

    act(() => {
      router.history.push("/?message=lost");
    });

    const notice = await screen.findByText(/The message was not found/u);

    expect(status).toContainElement(notice);
    opened.chat.close();
  });

  it("says that a message was not found, after ten pages at most", async () => {
    const opened = await openConversation(messages(1300));
    const loadOlder = vi.spyOn(opened.chat, "loadOlder");
    const list = await showMessageList(opened, { path: "/?message=lost" });

    await expect(
      screen.findByText(/The message was not found/u),
    ).resolves.toBeVisible();
    expect(loadOlder.mock.calls.length).toBeLessThanOrEqual(11);

    await user.click(screen.getByRole("button", { name: "Close" }));

    expect(screen.queryByText(/not found/u)).not.toBeInTheDocument();
    expect(list).toHaveFocus();
    opened.chat.close();
  });
});
