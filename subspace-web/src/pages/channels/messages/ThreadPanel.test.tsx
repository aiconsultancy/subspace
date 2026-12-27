import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it } from "vitest";

import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";
import { openConversation, reader } from "@/test/chat.ts";
import { LiveConversation } from "@/test/LiveConversation.tsx";
import { renderWithProviders } from "@/test/render.tsx";
import { createTestServices } from "@/test/services.ts";

import { ThreadPanel } from "./ThreadPanel.tsx";

import type { OpenedConversation } from "@/test/chat.ts";

const chats: OpenedConversation[] = [];

/** The ID that the stand-in server gives the message in this place. */
const idOf = (place: number) => `message-${place}`;

const replyTo = (id: string) => ({ tags: { "+draft/reply": id } });

type Before = Parameters<typeof openConversation>[0];

async function showThread(before: Before, opened: string) {
  const conversation = await openConversation(before);
  const services = createTestServices();

  chats.push(conversation);

  const show = () =>
    renderWithProviders(
      <LiveConversation opened={conversation}>
        {(current) => <ThreadPanel conversation={current} opened={opened} />}
      </LiveConversation>,
      services,
    );

  return { ...conversation, services, show, user: userEvent.setup() };
}

const thread = () => within(screen.getByRole("region", { name: "Thread" }));

const box = () => screen.getByRole("textbox", { name: "Reply in the thread" });

const minute = 60_000;

describe("a thread", () => {
  afterEach(() => {
    for (const { chat } of chats.splice(0)) chat.close();
  });

  it("shows how a request stands, and sends a reply to its first message", async () => {
    const asked = Date.now() - 10 * minute;

    const progress = (stage: string, after: number) => ({
      nick: "example-perseus",
      text: stage,
      command: "NOTICE" as const,
      time: asked + after,
      tags: { "+draft/reply": idOf(1), "+stargate/progress": stage },
    });

    const { show, user, read } = await showThread(
      [
        { nick: reader, text: "example-perseus, is it ready?", time: asked },
        progress("accepted", 1000),
        progress("tool", 2000),
        progress("tool", minute),
        progress("completed", 2 * minute),
        {
          nick: "example-perseus",
          text: "It is ready.",
          time: asked + 2 * minute,
          ...replyTo(idOf(1)),
        },
      ],
      idOf(1),
    );

    const { container } = show();

    expect(thread().getByText(/is it ready\?/u)).toBeVisible();
    expect(
      thread()
        .getAllByRole("listitem")
        .map(({ textContent }) => textContent.replace(/\d\d:\d\d$/u, "")),
    ).toStrictEqual(["Accepted", "Using a tool", "Done in 2 min"]);
    expect(thread().getByText(/It is ready\./u)).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.type(box(), "Thank you{Enter}");
    await waitFor(() => {
      expect(read().view.lines.at(-1)).toMatchObject({
        text: "Thank you",
        replyTo: idOf(1),
      });
    });
    await expect(thread().findByText(/Thank you/u)).resolves.toBeVisible();
  });

  it("names the officers when there are several, the failed one first", async () => {
    const asked = Date.now() - minute;

    const { show } = await showThread(
      [
        {
          nick: reader,
          text: "@example-moss @example-sable Report, please",
          time: asked,
        },
        ...[
          ["example-moss", "completed"],
          ["example-sable", "failed"],
        ].map(([nick = "", stage = ""]) => ({
          nick,
          text: stage,
          command: "NOTICE" as const,
          time: asked + 5000,
          tags: { "+draft/reply": idOf(1), "+stargate/progress": stage },
        })),
      ],
      idOf(1),
    );

    show();

    const [failed, done] = thread().getAllByText(/^(?:Moss|Sable)$/u);

    expect(failed).toHaveTextContent("Sable");
    expect(done).toHaveTextContent("Moss");
    expect(thread().getByText("Failed after 5 s")).toBeVisible();
  });

  it("opens with the newest 40 replies, and offers the earlier ones", async () => {
    const start = Date.now() - 60 * minute;

    const { show, user, say } = await showThread(
      [
        { nick: reader, text: "How is it going?", time: start },
        ...Array.from({ length: 45 }, (_, index) => ({
          nick: "example-moss",
          text: `Report ${index + 1}.`,
          time: start + (index + 1) * 1000,
          ...replyTo(idOf(1)),
        })),
      ],
      idOf(1),
    );

    show();

    expect(thread().getAllByText(/Report \d+\./u)).toHaveLength(40);

    say("example-moss", "Report 46.", replyTo(idOf(1)));
    await expect(thread().findByText(/Report 46\./u)).resolves.toBeVisible();

    await user.click(
      thread().getByRole("button", { name: "Show earlier replies" }),
    );
    expect(thread().getAllByText(/Report \d+\./u)).toHaveLength(46);
    expect(screen.getByRole("region", { name: "Thread" })).toHaveFocus();
  });

  it("loads a first message that is missing, and keeps the draft with the thread", async () => {
    const start = Date.now() - 600 * minute;

    const { show, user, services, read } = await showThread(
      [
        { nick: reader, text: "Where were we?", time: start },
        {
          nick: "example-moss",
          text: "Here.",
          time: start + minute,
          ...replyTo(idOf(1)),
        },
        {
          nick: "example-moss",
          text: "And there.",
          time: start + 2 * minute,
          ...replyTo(idOf(2)),
        },
        ...Array.from({ length: 99 }, (_, index) => ({
          nick: "example-sable",
          text: `Other ${index + 1}`,
          time: start + (index + 3) * minute,
        })),
      ],
      idOf(2),
    );

    const container = show();

    await user.type(box(), "Thanks");
    await user.click(
      thread().getByRole("button", { name: "Load earlier messages" }),
    );

    await expect(
      thread().findByText(/Where were we\?/u),
    ).resolves.toBeVisible();
    expect(thread().getAllByText(/Here\.|And there\./u)).toHaveLength(2);
    expect(box()).toHaveValue("Thanks");
    expect(
      chatDraftsFor(services).get(
        chatDraftKey(read().fleet.id, read().channel.name, idOf(1)),
      ),
    ).toBe("Thanks");
    await expect(axe(container.container)).resolves.toHaveNoViolations();
  });
});
