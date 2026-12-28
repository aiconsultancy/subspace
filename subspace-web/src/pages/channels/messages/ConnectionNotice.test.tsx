import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { openConversation } from "@/test/chat.ts";

import { ConnectionNotice } from "./ConnectionNotice.tsx";

import type { OpenedConversation } from "@/test/chat.ts";

const closers: (() => void)[] = [];

/** The notice above a box that takes the focus from it. */
async function show() {
  const opened = await openConversation([
    { nick: "rui", text: "Good morning", time: Date.now() - 1000 },
  ]);

  closers.push(() => {
    opened.chat.close();
  });

  const result = render(
    <main>
      <ConnectionNotice
        fleetName="Example fleet"
        chat={opened.chat}
        onLeave={() => {
          screen.getByRole("textbox").focus();
        }}
      />
      <textarea aria-label="Message" />
    </main>,
  );

  return { ...opened, ...result };
}

async function reconnect({ mend }: Pick<OpenedConversation, "mend">) {
  mend();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await vi.waitFor(() => {
    expect(screen.queryByText("Reconnecting to Example fleet")).toBeNull();
  });
}

describe("the notice of a lost connection", () => {
  afterEach(() => {
    for (const close of closers.splice(0)) close();
  });

  it("shows nothing while the chat works", async () => {
    await show();
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
  });

  it("says what is lost, why, and what still works", async () => {
    const { container, cut } = await show();

    act(cut);

    const notice = within(screen.getByRole("status"));

    expect(notice.getByText("Reconnecting to Example fleet")).toBeVisible();
    expect(
      notice.getByText("The chat server cannot be reached."),
    ).toBeVisible();
    expect(
      notice.getByText(/^Messages you can already see stay here\./u),
    ).toBeVisible();
    expect(notice.getByText(/^Status still updates/u)).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("stays the same through an attempt that fails", async () => {
    const { cut } = await show();

    act(cut);

    const title = screen.getByText("Reconnecting to Example fleet");

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(title).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toHaveFocus();
  });

  it("goes when the chat is back, keeps the messages, and has something else take the focus", async () => {
    const opened = await show();

    act(opened.cut);
    await reconnect(opened);
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
    expect(opened.read().view.lines).toMatchObject([{ text: "Good morning" }]);
  });

  it("leaves the focus where it is when that is elsewhere", async () => {
    const { chat, cut, mend } = await show();

    act(cut);
    mend();
    act(chat.checkNow);
    await vi.waitFor(() => {
      expect(screen.getByRole("status")).toBeEmptyDOMElement();
    });
    expect(document.body).toHaveFocus();
  });
});
