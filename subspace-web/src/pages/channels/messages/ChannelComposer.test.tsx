import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { chatDraftKey, chatDraftsFor } from "@/integrations/chat/drafts.ts";
import { openConversation, reader } from "@/test/chat.ts";
import { LiveConversation } from "@/test/LiveConversation.tsx";
import { renderWithProviders } from "@/test/render.tsx";

import { ChannelComposer } from "./ChannelComposer.tsx";

import type { OpenedConversation } from "@/test/chat.ts";

const chats: OpenedConversation[] = [];

async function showComposer(options?: { readonly canMessage: boolean }) {
  const opened = await openConversation([], options);

  chats.push(opened);

  const show = (
    services?: ReturnType<typeof renderWithProviders>["services"],
  ) =>
    renderWithProviders(
      <LiveConversation opened={opened}>
        {(conversation) => <ChannelComposer conversation={conversation} />}
      </LiveConversation>,
      services,
    );

  return { ...opened, ...show(), show, user: userEvent.setup() };
}

const box = () =>
  screen.getByRole<HTMLTextAreaElement>("textbox", {
    name: "Message #example-starbase",
  });

const button = (name: string) => screen.getByRole("button", { name });

const texts = ({ read }: Pick<OpenedConversation, "read">) =>
  read().view.lines.map(({ text }) => text);

describe("the message box", () => {
  afterEach(() => {
    for (const { chat } of chats.splice(0)) chat.close();
  });

  it("sends with Enter, once, and starts a new line with Shift+Enter", async () => {
    const opened = await showComposer();

    expect(button("Send")).toBeDisabled();
    await opened.user.type(box(), "First{Shift>}{Enter}{/Shift}second");
    fireEvent.keyDown(box(), { key: "Enter" });
    fireEvent.keyDown(box(), { key: "Enter", repeat: true });

    expect(box()).toHaveValue("");
    await waitFor(() => {
      expect(texts(opened)).toStrictEqual(["First\nsecond"]);
    });
    expect(box()).toHaveFocus();
  });

  it("makes Enter a new line where the keyboard is on the screen", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(pointer: coarse)",
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    }));

    const { user } = await showComposer();

    await user.type(box(), "First{Enter}second");
    vi.unstubAllGlobals();

    expect(box()).toHaveValue("First\nsecond");
  });

  it("tells the others while something is being written", async () => {
    const { user, chat } = await showComposer();
    const setTyping = vi.spyOn(chat, "setTyping");

    await user.type(box(), "H");
    expect(setTyping).toHaveBeenLastCalledWith("#example-starbase", "active");
    await user.clear(box());
    expect(setTyping).toHaveBeenLastCalledWith("#example-starbase", "done");
  });

  it("does not send the Enter that ends a composition", async () => {
    const opened = await showComposer();

    await opened.user.type(box(), "こんにちは");
    fireEvent.keyDown(box(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(box(), { key: "Enter", keyCode: 229 });

    expect(box()).toHaveValue("こんにちは");
    expect(texts(opened)).toStrictEqual([]);
  });

  it("keeps a refused message with its reason, beside what was written since", async () => {
    const { user, container } = await showComposer();
    const long = "a".repeat(5000);

    fireEvent.change(box(), { target: { value: long } });
    await user.click(button("Send"));
    await user.type(box(), "Something else");

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      "The message is too long.",
    );
    await expect(axe(container)).resolves.toHaveNoViolations();

    await user.click(button("Edit"));
    expect(box()).toHaveValue(`${long}\nSomething else`);
    expect(box()).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("shows what is under way, and says that it may have arrived when nobody knows", async () => {
    const { cut } = await showComposer();

    fireEvent.change(box(), { target: { value: "Are you there?" } });
    fireEvent.click(button("Send"));
    expect(screen.getByText("Sending: Are you there?")).toBeVisible();
    cut();

    const notice = await screen.findByRole("alert");

    expect(notice).toHaveTextContent("It may have arrived.");
    expect(notice).not.toHaveTextContent("Not sent");
    expect(button("Send again")).toBeDisabled();
  });

  it("forgets a message that nobody confirmed once the channel holds it", async () => {
    const opened = await showComposer();

    fireEvent.change(box(), { target: { value: "Are you there?" } });
    fireEvent.click(button("Send"));
    opened.cut();
    await screen.findByRole("alert");
    opened.mend();
    opened.chat.checkNow();

    await waitFor(() => {
      expect(texts(opened)).toStrictEqual(["Are you there?"]);
    });
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });

  it("keeps an unconfirmed message beside another with the same words", async () => {
    const opened = await showComposer();

    await act(async () =>
      chatDraftsFor(opened.services).send(
        chatDraftKey(opened.read(), null),
        "Are you there?",
        async () => ({ status: "unconfirmed" }),
      ),
    );
    opened.say(reader, "Are you there?");

    await waitFor(() => {
      expect(texts(opened)).toStrictEqual(["Are you there?"]);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("Not confirmed");
  });

  it("takes text while the chat is not connected, and waits to send it", async () => {
    const { user, cut } = await showComposer();

    cut();
    await user.type(box(), "Later{Enter}");

    expect(box()).toHaveValue("Later");
    expect(box()).toHaveAccessibleDescription(
      "You can send once the chat is connected.",
    );
    expect(button("Send")).toBeDisabled();
  });

  it("keeps the draft while the person is elsewhere", async () => {
    const { user, unmount, show, services } = await showComposer();

    await user.type(box(), "Half a thou");
    unmount();
    show(services);

    expect(box()).toHaveValue("Half a thou");
  });

  it("suggests officers, and leaves a first word alone until one is chosen", async () => {
    const opened = await showComposer();
    const { user, container } = opened;

    await user.type(box(), "Ask @mo");
    expect(screen.getByRole("option", { name: /Moss/u })).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.keyboard("{Enter}");
    expect(box()).toHaveValue("Ask @example-moss ");

    await user.clear(box());
    await user.type(box(), "jun{ArrowDown}{Enter}");
    expect(box()).toHaveValue("example-juno, ");

    await user.clear(box());
    await user.type(box(), "Sab{Enter}");
    await waitFor(() => {
      expect(texts(opened)).toStrictEqual(["Sab"]);
    });
  });

  it("brings a suggestion into view once an arrow key gets to it", async () => {
    const { user } = await showComposer();

    // Each 30 px high, in a list of 45 px; jsdom lays nothing out.
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(30);
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(45);
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(
      function offsetTop(this: HTMLElement) {
        return screen.getAllByRole("option").indexOf(this) * 30;
      },
    );

    await user.type(box(), "@example{ArrowUp}");

    const list = screen.getByRole("listbox");
    const options = screen.getAllByRole("option");

    expect(options.at(-1)).toHaveAttribute("aria-selected", "true");
    expect(list.scrollTop).toBe(options.length * 30 - 45);

    await user.type(box(), "{ArrowDown}");
    expect(list.scrollTop).toBe(0);
  });

  it("shows the suggestions from the first one again once more is typed", async () => {
    const { user } = await showComposer();
    const list = () => screen.getByRole("listbox");

    await user.type(box(), "@exam");
    list().scrollTop = 60;
    await user.type(box(), "ple");

    expect(list().scrollTop).toBe(0);
    expect(screen.getAllByRole("option")[0]).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("says who can read a message, and addresses the officer", async () => {
    const { user } = await showComposer();

    expect(
      screen.getByText("Everyone in the channel can read it. No credentials."),
    ).toBeVisible();

    await user.type(box(), "Any news?");
    await user.click(button("Address the officer"));

    expect(box()).toHaveValue("example-rowan, Any news?");
    expect(box()).toHaveFocus();
  });

  it("says so when the person can only read", async () => {
    const { container } = await showComposer({ canMessage: false });

    expect(screen.queryByRole("textbox")).toBeNull();
    expect(
      screen.getByText(/^You can read this channel\. Only its admirals/u),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});

describe("the activity line", () => {
  afterEach(() => {
    for (const { chat } of chats.splice(0)) chat.close();
  });

  it("names who is typing and which officers work, but nobody who is away", async () => {
    const { say, server, read } = await showComposer();

    const typing = {
      command: "TAGMSG",
      tags: { "+typing": "active" },
    } as const;

    const asked = say("jon.bell", "@example-moss @example-juno Any news?");

    const work = {
      command: "NOTICE",
      tags: { "+draft/reply": asked, "+stargate/progress": "tool" },
    } as const;

    say("example-moss", "Using a tool", work);
    say("example-juno", "Using a tool", work);
    say("example-juno", "", typing);
    say("example-sable", "", typing);

    await expect(
      screen.findByText(
        "Moss is using a tool… · Juno is using a tool… · Sable is typing…",
      ),
    ).resolves.toBeVisible();

    server.setAway("example-moss", true);
    await waitFor(() => {
      expect(read().view.people).toContainEqual({
        nick: "example-moss",
        away: true,
      });
    });
    await expect(
      screen.findByText("Juno is using a tool… · Sable is typing…"),
    ).resolves.toBeVisible();
  });
});
