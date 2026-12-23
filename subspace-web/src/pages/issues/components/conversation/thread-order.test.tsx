import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";

import { commentOrderKey } from "@/lib/comment-order.ts";
import { activity, article, formOf } from "@/test/conversation.ts";
import { renderApp } from "@/test/render.tsx";

/** The first words of each sample comment the tests look for. */
const starts = [
  "Should the stream share",
  "Share it",
  "sends a keepalive",
  "Proxies buffer",
  "This comment was deleted",
  "Shipping on Friday",
  "Agreed",
];

/** The first words of each comment, roots and replies, in reading order. */
function commentOrder(root: HTMLElement) {
  return within(root)
    .getAllByRole("article")
    .map((item) => starts.find((start) => item.textContent.includes(start)));
}

/** The first comment shown, root or reply. */
function firstComment(panel: HTMLElement) {
  const [first] = within(panel).getAllByRole("article");

  if (!first) throw new Error("No comments");

  return first;
}

/** The last comment shown, root or reply. */
function lastComment(panel: HTMLElement) {
  const last = within(panel).getAllByRole("article").at(-1);

  if (!last) throw new Error("No comments");

  return last;
}

/** The thread (root, replies and forms) a comment belongs to. */
function threadOf(comment: HTMLElement) {
  const found = comment.closest("li");

  if (!found) throw new Error("The comment is not in a thread");

  return found;
}

/** True when `first` comes before `second` in the page. */
function precedes(first: Node, second: Node) {
  return (
    first.compareDocumentPosition(second) === Node.DOCUMENT_POSITION_FOLLOWING
  );
}

/** The panel's "Comment order" switch: its two buttons. */
function orderSwitch(panel: HTMLElement) {
  const group = within(panel).getByRole("group", { name: "Comment order" });

  return {
    newest: within(group).getByRole("button", { name: "Newest first" }),
    oldest: within(group).getByRole("button", { name: "Oldest first" }),
  };
}

/** The new comment box. */
function commentBox(panel: HTMLElement) {
  return within(panel).getByRole("textbox", { name: "Add a comment" });
}

/** Posts a top-level comment and waits for it to show. */
async function postComment(panel: HTMLElement, text: string) {
  const user = userEvent.setup();

  await user.type(commentBox(panel), text);
  await user.click(within(panel).getByRole("button", { name: "Comment" }));
  await within(panel).findByText(text);
}

describe("the comment order", () => {
  it("opens on newest first", async () => {
    const { panel } = await activity();
    const { newest, oldest } = orderSwitch(panel);

    expect(newest).toHaveAttribute("aria-pressed", "true");
    expect(oldest).toHaveAttribute("aria-pressed", "false");
    // All threads, the latest started first; replies oldest first.
    expect(commentOrder(panel)).toStrictEqual([
      "Proxies buffer",
      "This comment was deleted",
      "sends a keepalive",
      "Should the stream share",
      "Share it",
    ]);
  });

  it("puts the box under the header, after the activity and above the threads", async () => {
    const { panel } = await activity();
    const box = commentBox(panel);

    expect(
      precedes(within(panel).getByRole("heading", { name: "Comments" }), box),
    ).toBe(true);
    expect(
      precedes(within(panel).getByText("moved this to In progress"), box),
    ).toBe(true);
    expect(precedes(box, firstComment(panel))).toBe(true);
  });

  it("shows everyone's threads newest first, with the same counts", async () => {
    const { user, panel } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    await user.click(within(whose).getByRole("button", { name: /^All/u }));

    expect(commentOrder(panel)).toStrictEqual([
      "Proxies buffer",
      "This comment was deleted",
      "sends a keepalive",
      "Should the stream share",
      "Share it",
    ]);
    expect(whose).toHaveTextContent("All3People2Agents1");
  });

  it("puts the oldest thread first and the box under the threads", async () => {
    const { user, panel } = await activity();
    const { newest, oldest } = orderSwitch(panel);

    await user.click(oldest);

    expect(oldest).toHaveAttribute("aria-pressed", "true");
    expect(newest).toHaveAttribute("aria-pressed", "false");
    expect(commentOrder(panel)).toStrictEqual([
      "Should the stream share",
      "Share it",
      "sends a keepalive",
      "Proxies buffer",
      "This comment was deleted",
    ]);
    expect(precedes(lastComment(panel), commentBox(panel))).toBe(true);
  });

  it("saves the choice and keeps focus on it", async () => {
    const { user, panel } = await activity();
    const { newest, oldest } = orderSwitch(panel);

    await user.click(oldest);

    expect(oldest).toHaveFocus();
    expect(localStorage.getItem(commentOrderKey)).toBe("oldest");

    await user.click(newest);

    expect(newest).toHaveFocus();
    expect(localStorage.getItem(commentOrderKey)).toBe("newest");
  });

  it("changes order from the keyboard", async () => {
    const { user, panel } = await activity();
    const { newest, oldest } = orderSwitch(panel);

    newest.focus();
    await user.tab();
    await user.keyboard("{Enter}");

    expect(oldest).toHaveAttribute("aria-pressed", "true");
    expect(oldest).toHaveFocus();

    await user.tab({ shift: true });
    await user.keyboard(" ");

    expect(newest).toHaveAttribute("aria-pressed", "true");
    expect(newest).toHaveFocus();
  });

  it("opens on the order this browser saved", async () => {
    localStorage.setItem(commentOrderKey, "oldest");

    const { panel } = await activity();

    expect(orderSwitch(panel).oldest).toHaveAttribute("aria-pressed", "true");
    expect(commentOrder(panel)[0]).toBe("Should the stream share");
  });

  it("opens on newest first for an unknown saved value", async () => {
    localStorage.setItem(commentOrderKey, "sideways");

    const { panel } = await activity();

    expect(orderSwitch(panel).newest).toHaveAttribute("aria-pressed", "true");
    expect(commentOrder(panel)[0]).toBe("Proxies buffer");
  });

  it("keeps the choice for the page when storage refuses it", async () => {
    const { user, panel } = await activity();
    const { oldest } = orderSwitch(panel);

    // Storage refuses from here on; refused reads are in `comment-order.test.ts`.
    const write = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Refused.", "SecurityError");
      });

    await user.click(oldest);

    expect(write).toHaveBeenCalledWith(commentOrderKey, "oldest");
    expect(oldest).toHaveAttribute("aria-pressed", "true");
    expect(commentOrder(panel)[0]).toBe("Should the stream share");
    expect(localStorage.getItem(commentOrderKey)).toBeNull();
  });

  it("keeps replies oldest first in either order", async () => {
    const { user, panel } = await activity();

    await user.click(
      within(article(panel, "Should the stream share")).getByRole("button", {
        name: "Reply",
      }),
    );
    const box = within(panel).getByRole("textbox", { name: "Reply" });

    await user.type(box, "Agreed.");
    await user.click(
      within(formOf(box)).getByRole("button", { name: "Reply" }),
    );
    await within(panel).findByText("Agreed.");

    const replies = () =>
      commentOrder(threadOf(article(panel, "Should the stream share")));

    expect(replies()).toStrictEqual([
      "Should the stream share",
      "Share it",
      "Agreed",
    ]);

    await user.click(orderSwitch(panel).oldest);

    expect(replies()).toStrictEqual([
      "Should the stream share",
      "Share it",
      "Agreed",
    ]);
  });

  it("shows a new comment directly under the box when the newest come first", async () => {
    const { panel } = await activity();

    await postComment(panel, "Shipping on Friday.");

    expect(firstComment(panel)).toHaveTextContent("Shipping on Friday.");
    expect(precedes(commentBox(panel), firstComment(panel))).toBe(true);
    expect(commentBox(panel)).toHaveValue("");
  });

  it("shows a new comment last, above the box, when the oldest come first", async () => {
    localStorage.setItem(commentOrderKey, "oldest");

    const { panel } = await activity();

    await postComment(panel, "Shipping on Friday.");

    expect(lastComment(panel)).toHaveTextContent("Shipping on Friday.");
    expect(precedes(lastComment(panel), commentBox(panel))).toBe(true);
  });

  it("shows a new comment the filter would hide, newest first", async () => {
    const { user, panel } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    await user.click(within(whose).getByRole("button", { name: /^Agents/u }));
    await postComment(panel, "Shipping on Friday.");

    expect(
      within(whose).getByRole("button", { name: /^People/u }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(firstComment(panel)).toHaveTextContent("Shipping on Friday.");
  });

  it("shows a new comment the filter would hide, oldest first", async () => {
    const { user, panel } = await activity();
    const whose = within(panel).getByRole("group", { name: "Whose comments" });

    await user.click(within(whose).getByRole("button", { name: /^Agents/u }));
    await user.click(orderSwitch(panel).oldest);
    await postComment(panel, "Shipping on Friday.");

    expect(
      within(whose).getByRole("button", { name: /^People/u }),
    ).toHaveAttribute("aria-pressed", "true");
    expect(lastComment(panel)).toHaveTextContent("Shipping on Friday.");
  });

  it("keeps the box's text when the order changes", async () => {
    const { user, panel } = await activity();

    await user.type(commentBox(panel), "Half a thought");
    await user.click(orderSwitch(panel).oldest);

    expect(commentBox(panel)).toHaveValue("Half a thought");

    await user.click(orderSwitch(panel).newest);

    expect(commentBox(panel)).toHaveValue("Half a thought");
  });

  it("shows the write notice with the box", async () => {
    const { user, panel } = await activity();

    await user.click(within(panel).getByRole("button", { name: "Comment" }));
    const notice = within(panel).getByRole("alert");

    expect(notice).toHaveTextContent("Write a comment first.");
    expect(precedes(notice, commentBox(panel))).toBe(true);
    expect(precedes(notice, firstComment(panel))).toBe(true);
  });

  it("puts the viewers' note in the box's place", async () => {
    const { user, panel } = await activity("viewer");

    const note = () =>
      within(panel).getByText("Viewers can read comments but not add them.");

    expect(precedes(note(), firstComment(panel))).toBe(true);

    await user.click(orderSwitch(panel).oldest);

    expect(precedes(lastComment(panel), note())).toBe(true);
  });

  it("offers the order with no comments", async () => {
    await renderApp("/issues/PLAT-1");

    const panel = await screen.findByRole(
      "region",
      { name: "Activity" },
      { timeout: 4000 },
    );

    await expect(
      within(panel).findByText("No comments yet."),
    ).resolves.toBeInTheDocument();
    expect(orderSwitch(panel).newest).toHaveAttribute("aria-pressed", "true");
  });

  it("passes an accessibility check in both orders", async () => {
    const { user, panel } = await activity();

    await expect(axe(panel)).resolves.toHaveNoViolations();

    await user.click(orderSwitch(panel).oldest);

    await expect(axe(panel)).resolves.toHaveNoViolations();
  });
});
