import { describe, expect, it } from "vitest";

import { createTestServices } from "@/test/services.ts";

import { chatDraftKey, chatDraftsFor, createChatDrafts } from "./drafts.ts";

import type { SendResult } from "@/lib/irc/model.ts";

const fleet = { id: "00000000-0000-4000-8000-000000000040" };
const starbase = { fleet, channel: { name: "#example-starbase" } };
const channel = chatDraftKey(starbase, null);
const thread = chatDraftKey(starbase, "message-1");

const refused = { status: "refused", reason: "Not now." } as const;

/** A send that waits until the test says how it ended. */
function pendingSend() {
  return Promise.withResolvers<SendResult>();
}

describe("chat drafts", () => {
  it("keeps the text of each channel and each thread", () => {
    const drafts = createChatDrafts();

    drafts.set(channel, "Good morning");
    drafts.set(thread, "Thank you");

    expect(drafts.get(channel).text).toBe("Good morning");
    expect(drafts.get(thread).text).toBe("Thank you");
    expect(
      chatDraftKey({ fleet, channel: { name: "#Example-Starbase" } }, null),
    ).toBe(channel);
  });

  it("holds a message until it has arrived", async () => {
    const drafts = createChatDrafts();
    const { promise, resolve } = pendingSend();
    const sending = drafts.send(channel, "Hello", async () => promise);

    expect(drafts.get(channel).unsent).toMatchObject([
      { text: "Hello", result: null },
    ]);

    resolve({ status: "sent" });
    await sending;

    expect(drafts.get(channel).unsent).toStrictEqual([]);
  });

  it("keeps a refused message until it is dismissed", async () => {
    const drafts = createChatDrafts();

    await drafts.send(channel, "Hello", async () => refused);

    expect(drafts.get(channel).unsent).toMatchObject([
      { text: "Hello", result: refused },
    ]);

    for (const { id } of drafts.get(channel).unsent) drafts.discard(id);

    expect(drafts.get(channel).unsent).toStrictEqual([]);
  });

  it("brings nothing back once the session has ended", async () => {
    const services = createTestServices();
    const drafts = chatDraftsFor(services);
    const { promise, resolve } = pendingSend();
    const sending = drafts.send(channel, "Hello", async () => promise);

    drafts.set(channel, "And");
    services.sessionResets.run();
    resolve(refused);
    await sending;

    expect(chatDraftsFor(services)).toBe(drafts);
    expect(drafts.get(channel).text).toBe("");
    expect(drafts.get(channel).unsent).toStrictEqual([]);
  });

  it("moves a draft, and what is under way, below what is there", async () => {
    const drafts = createChatDrafts();
    const { promise, resolve } = pendingSend();
    const sending = drafts.send(channel, "Hello", async () => promise);

    drafts.set(channel, "Second");
    drafts.set(thread, "First");
    drafts.move(channel, thread);
    resolve(refused);
    await sending;

    expect(drafts.get(channel).text).toBe("");
    expect(drafts.get(thread).text).toBe("First\nSecond");
    expect(drafts.get(thread).unsent).toMatchObject([
      { text: "Hello", result: refused },
    ]);
  });

  it("gives the focus once, to the box it was asked for", () => {
    const drafts = createChatDrafts();

    drafts.askFocus(thread);

    expect(drafts.takeFocus(channel)).toBe(false);
    expect(drafts.takeFocus(thread)).toBe(true);
    expect(drafts.takeFocus(thread)).toBe(false);
  });
});
