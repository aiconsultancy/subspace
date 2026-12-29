import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http } from "msw";
import { describe, expect, it } from "vitest";

import { documentCommentId } from "@/mocks/fixtures/document-comments.ts";
import { notificationSeeds } from "@/mocks/fixtures/notifications.ts";
import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { problem } from "@/mocks/http.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const mention = "You were mentioned in PLAT-31";
const reply = "New reply on D-00042-PLAT";

const { brief } = webDocumentIds;
const briefComment = { name: "Customer portal brief" };

describe("a document in the Inbox", () => {
  it("opens where the document is read, at the comment, and is then read", async () => {
    const { router } = await renderApp("/inbox?types=documents");
    const link = await screen.findByRole("link", briefComment);

    expect(link).toHaveAttribute(
      "href",
      `/documents/${brief}#comment-${documentCommentId(8)}`,
    );
    await userEvent.setup().click(link);
    await expect(
      screen.findByRole("article", briefComment),
    ).resolves.toBeVisible();
    expect(router.state.location).toMatchObject({
      pathname: `/projects/WEB/documents/${brief}`,
      hash: `comment-${documentCommentId(8)}`,
    });
    await screen.findByRole("link", { name: /^Inbox\s*10\s*unread$/u });
  });

  it("stays, unread, when the document is gone", async () => {
    server.use(
      http.get(`*/api/v1/documents/${brief}`, () =>
        problem(404, "Document not found."),
      ),
    );

    const { router } = await renderApp("/inbox?types=documents");

    await userEvent
      .setup()
      .click(await screen.findByRole("link", briefComment));
    await expect(
      screen.findByText(/^This linked record isn’t available\./u),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe("/inbox");
    expect(
      screen.getByRole("button", { name: "Mark read: Customer portal brief" }),
    ).toBeVisible();
  });
});

describe("Inbox navigation", () => {
  it("links to both kinds of comments and marks a middle-click read without leaving the Inbox", async () => {
    const { router } = await renderApp("/inbox", { persona: "contributor" });
    const link = await screen.findByRole("link", { name: mention });
    const issue = notificationSeeds[0];
    const decision = notificationSeeds[1];

    expect(link).toHaveAttribute(
      "href",
      `/issues/${issue.issueId}#comment-${issue.commentId}`,
    );
    expect(screen.getByRole("link", { name: reply })).toHaveAttribute(
      "href",
      `/decisions/${decision.decisionId}#comment-${decision.commentId}`,
    );
    fireEvent(link, new MouseEvent("auxclick", { button: 2, bubbles: true }));
    expect(link).toBeInTheDocument();
    fireEvent(link, new MouseEvent("auxclick", { button: 1, bubbles: true }));
    await waitFor(() => {
      expect(link).not.toBeInTheDocument();
    });
    expect(router.state.location.pathname).toBe("/inbox");
  });

  it("moves focus to the next notification when marking an unread row read", async () => {
    await renderApp("/inbox", { persona: "contributor" });
    const user = userEvent.setup();

    const mark = await screen.findByRole("button", {
      name: `Mark read: ${mention}`,
    });

    await user.click(mark);
    await waitFor(() => {
      expect(screen.getByRole("link", { name: reply })).toHaveFocus();
    });
  });

  it("moves focus to the empty state after the last filtered row disappears", async () => {
    await renderApp("/inbox?types=mentioned&from=people", {
      persona: "contributor",
    });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: `Mark read: ${mention}` }),
    );

    const heading = await screen.findByRole("heading", {
      name: "No notifications match these filters",
    });

    expect(document.activeElement).toContainElement(heading);
  });

  it("clears filters in the current history entry and retains the Important preference", async () => {
    const { router } = await renderApp("/inbox", { persona: "contributor" });
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: /^Important\s*7$/u }),
    );
    await user.click(screen.getByRole("button", { name: "All" }));
    await user.click(screen.getByRole("button", { name: /^People/u }));
    await user.click(screen.getByRole("button", { name: /^Mentions/u }));
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    await screen.findByRole("button", { name: /^Important/u, pressed: false });
    expect({ ...router.state.location.search }).toStrictEqual({
      view: "all",
      important: false,
    });
    act(() => {
      router.history.back();
    });
    await screen.findByRole("button", { name: /^Unread/u, pressed: true });
    expect({ ...router.state.location.search }).toStrictEqual({
      important: true,
    });
    await act(async () =>
      router.navigate({
        to: "/inbox",
        search: {
          from: undefined,
          types: undefined,
          important: undefined,
          view: undefined,
        },
      }),
    );
    await screen.findByRole("button", { name: /^Important/u, pressed: true });
  });
});
