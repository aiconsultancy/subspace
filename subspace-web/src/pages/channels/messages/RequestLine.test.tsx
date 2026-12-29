import { act, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";
import { replyTag } from "@/lib/irc/read-line.ts";
import { openConversation, reader } from "@/test/chat.ts";
import { showConversation } from "@/test/show-conversation.tsx";

import { RequestLine } from "./RequestLine.tsx";

import type { SendResult } from "@/lib/irc/model.ts";
import type { ChatRecord } from "@/mocks/irc-server.ts";
import type { OpenedConversation } from "@/test/chat.ts";

const minute = 60_000;

/** Shows what came of the first message of a conversation. */
const show = async (opened: OpenedConversation) =>
  showConversation(opened, (conversation) =>
    conversation.view.lines
      .slice(0, 1)
      .map((line) => (
        <RequestLine key={line.id} conversation={conversation} line={line} />
      )),
  );

/** Ada asks officers for something, some minutes ago. */
const request = (text: string, ago: number) => ({
  nick: reader,
  text,
  time: Date.now() - ago * minute,
});

/** An officer's gateway tells how the request stands. */
const progress = (
  nick: string,
  stage: string,
  time: number,
  result?: string,
): ChatRecord => ({
  channel: "#example-starbase",
  nick,
  command: "NOTICE",
  text: stage,
  tags: {
    [replyTag]: "message-1",
    "+stargate/progress": stage,
    ...(result === undefined ? {} : { "+stargate/result": result }),
  },
  time,
});

describe("RequestLine", () => {
  it("says how long a request took, and counts the replies", async () => {
    const asked = request("example-perseus: is the build green?", 10);

    const opened = await openConversation([
      asked,
      progress("example-perseus", "completed", asked.time + 242_000),
      {
        nick: "example-perseus",
        text: "It is",
        time: asked.time + 241_000,
        tags: { [replyTag]: "message-1" },
      },
    ]);

    await show(opened);

    const link = screen.getByRole("link", {
      name: /^1 reply\s*Last reply \d\d:\d\d\s*Perseus · Done in 4 min 2 s\s*Open the thread$/u,
    });

    expect(link).toHaveAttribute(
      "href",
      expect.stringContaining("details=thread&thread=message-1"),
    );
    opened.chat.close();
  });

  it("runs a clock while an officer works, and stops it without a connection", async () => {
    const asked = request("example-perseus: is the build green?", 3);
    const opened = await openConversation([asked]);

    await show(opened);

    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    act(() => {
      opened.say("example-perseus", "", {
        ...progress("example-perseus", "tool", Date.now()),
      });
    });

    const note = await screen.findByRole("note", { name: "Request status" });
    expect(note).toHaveTextContent(/Perseus · Using a tool 3:0\d/u);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();

    act(() => {
      opened.cut();
    });

    expect(note).toHaveTextContent(
      /Perseus · Using a tool, last update \d\d:\d\d/u,
    );
    opened.chat.close();
  });

  it("puts the officer whose request ended worst first", async () => {
    const asked = request("@example-perseus @example-moss check your ship", 10);

    const opened = await openConversation([
      asked,
      progress("example-moss", "completed", asked.time + 60_000),
      progress("example-perseus", "completed", asked.time + 1000, "no-output"),
    ]);

    await show(opened);

    expect(
      screen.getByRole("note", { name: "Request status" }),
    ).toHaveTextContent(/Perseus · No output after 1 s, Moss · Done in 1 min/u);
    opened.chat.close();
  });

  it("tells the reader's replies that were refused from those that may have arrived", async () => {
    const opened = await openConversation([request("Good morning", 1)]);
    const { services } = await show(opened);

    const reply = async (result: SendResult) =>
      act(async () => {
        await chatDraftsFor(services).send(
          chatDraftKey(opened.read(), "message-1"),
          "Good morning to you",
          async () => result,
        );
      });

    await reply({ status: "unconfirmed" });

    const link = screen.getByRole("link", { name: /Review unsent replies/u });
    expect(link).toHaveTextContent("1 reply not confirmed");
    await reply({ status: "refused", reason: "Too long." });
    expect(link).toHaveTextContent("1 reply not sent · 1 reply not confirmed");
    expect(link).toHaveAttribute(
      "href",
      expect.stringContaining("thread=message-1"),
    );
    opened.chat.close();
  });

  it("shows nothing for a message that nobody answered", async () => {
    const opened = await openConversation([request("Good morning", 1)]);

    await show(opened);

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    opened.chat.close();
  });
});
