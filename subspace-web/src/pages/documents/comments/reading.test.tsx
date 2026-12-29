import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, delay, http } from "msw";
import { describe, expect, it } from "vitest";

import { webDocumentIds } from "@/mocks/fixtures/web/ids.ts";
import { comments, view } from "@/mocks/handlers/document-comments-store.ts";
import {
  box,
  briefPath,
  briefText,
  changeElsewhere,
  commentSaying,
  openComments,
  said,
  threadOf,
} from "@/test/document-comments.ts";
import { countRequests } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const { brief } = webDocumentIds;
const path = `*/api/v1/documents/${brief}/comments`;

/** Copies of a seeded comment, so many of them. */
function many(count: number) {
  const [first] = comments;

  if (!first) throw new Error("There are no comments.");

  return Array.from({ length: count }, (_, index) => ({
    ...first,
    id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    parentCommentId: null,
    passage: null,
    body: `Note ${String(index + 1)}.`,
    createdAt: "2026-12-04T09:00:00Z",
  }));
}

const list = () => within(screen.getByRole("region", { name: "Comments" }));

describe("reading the comments on a document", () => {
  it("reads every page of a long list", { timeout: 30_000 }, async () => {
    comments.push(...many(201));
    await openComments();
    await expect(threadOf("Note 201.")).resolves.toBeVisible();
    expect(
      screen.getByRole("button", { name: /^Comments/u }),
    ).toHaveTextContent("Comments210");
    expect(list().queryByText(/^Only the first/u)).toBeNull();
  });

  it("says so when there are more than it reads", async () => {
    // Each page has one comment, and there is always another page.
    server.use(
      http.get(path, ({ request }) => {
        const after = Number(new URL(request.url).searchParams.get("cursor"));

        return HttpResponse.json({
          items: many(after + 1)
            .slice(after)
            .map((comment) => view(comment)),
          nextCursor: String(after + 1),
        });
      }),
    );
    await openComments();
    expect(
      list().getByText("Only the first 2,000 threads are shown."),
    ).toBeVisible();
  });

  it("says that they did not load, and reads them again", async () => {
    server.use(http.get(path, () => HttpResponse.json({}, { status: 500 })));
    await openComments();
    expect(list().getByText("The comments did not load.")).toBeVisible();
    expect(within(briefText()).queryByRole("button")).toBeNull();
    // The document can be read, and commented on, all the same.
    expect(box()).toBeEnabled();
    server.resetHandlers();
    await userEvent.click(list().getByRole("button", { name: "Try again" }));
    await expect(threadOf(said.today)).resolves.toBeVisible();
  });

  it("hears of a comment that someone else writes, edits, resolves or deletes", async () => {
    const { live } = await openComments();

    await waitFor(() => {
      expect(live.watched()).not.toHaveLength(0);
    });
    changeElsewhere(said.role, { body: "Changed elsewhere.", resolved: true });
    act(() => {
      live.documentChanged(brief, "a-comment");
    });
    await expect(threadOf("Changed elsewhere.")).resolves.toHaveTextContent(
      "Resolved",
    );
    expect(
      within(briefText()).queryByRole("button", { name: /^Comment by Lynx/u }),
    ).toBeNull();
  });

  it("stops reading replies when it has to read the comments again", async () => {
    const { live } = await openComments();
    const reads: AbortSignal[] = [];

    await waitFor(() => {
      expect(live.watched()).not.toHaveLength(0);
    });
    server.use(
      http.get(`${path}/:root/replies`, async ({ request }) => {
        reads.push(request.signal);
        await delay("infinite");
      }),
    );
    act(() => {
      live.documentChanged(brief, "a-comment");
    });
    await waitFor(() => {
      expect(reads).not.toHaveLength(0);
    });
    act(() => {
      live.documentChanged(brief, "a-comment");
    });
    await waitFor(() => {
      expect(reads[0]).toHaveProperty("aborted", true);
    });
  });

  it("does not read them again for another document", async () => {
    const { live } = await openComments();

    await waitFor(() => {
      expect(live.watched()).not.toHaveLength(0);
    });

    const reads = countRequests(
      server.events,
      `/api/v1/documents/${brief}/comments`,
    );

    act(() => {
      live.documentChanged(webDocumentIds.billing, "a-comment");
    });
    await act(async () => {});
    expect(reads()).toBe(0);
  });

  it("opens at a comment written while the page was closed, without a live connection", async () => {
    const { router } = await renderApp(briefPath, { persona: "contributor" });

    await threadOf(said.today);
    await act(async () => router.navigate({ to: "/projects" }));
    comments.push(...many(1));

    const { id } = commentSaying("Note 1.");

    await act(async () =>
      router.navigate({ to: briefPath, hash: `comment-${id}` }),
    );

    const text = await screen.findByText("Note 1.");

    await waitFor(() => {
      expect(text.closest(`#comment-${id}`)).toHaveFocus();
    });
  });

  it("opens at the comment that a link names, whatever the column showed", async () => {
    const { router } = await openComments();
    const { id } = commentSaying(said.receipts);

    await userEvent.click(screen.getByRole("button", { name: "Details" }));
    await act(async () =>
      router.navigate({ to: briefPath, hash: `comment-${id}` }),
    );

    const card = await threadOf(said.receipts);

    expect(card).toBeVisible();
    expect(card).toHaveClass("border-primary");
    await waitFor(() => {
      expect(screen.getByText(said.receipts).closest("article")).toHaveFocus();
    });
  });

  it("opens at that comment each time, and keeps the details until then", async () => {
    const { id } = commentSaying(said.receipts);

    // As the inbox links to it.
    const link = {
      to: briefPath,
      hash: `comment-${id}`,
      hashScrollIntoView: false,
    };

    const { router } = await openComments(`${briefPath}#${link.hash}`);

    const details = () => screen.getByRole("button", { name: "Details" });

    await userEvent.click(details());
    await userEvent.click(
      screen.getByRole("button", { name: "Edit document" }),
    );
    await screen.findByRole("textbox", { name: "Markdown content" });
    expect(details()).toHaveAttribute("aria-pressed", "true");
    await act(async () => router.navigate({ to: "/projects" }));
    await act(async () => router.navigate(link));
    await waitFor(() => {
      expect(screen.getByText(said.receipts).closest("article")).toHaveFocus();
    });
    expect(details()).toHaveAttribute("aria-pressed", "false");
  });

  it("keeps the sidebar choice and focus when the current route reloads", async () => {
    const { id } = commentSaying(said.receipts);
    const { router } = await openComments(`${briefPath}#comment-${id}`);

    await waitFor(() => {
      expect(screen.getByText(said.receipts).closest("article")).toHaveFocus();
    });

    await userEvent.click(box());
    await act(async () => router.invalidate());
    expect(box()).toHaveFocus();

    const details = screen.getByRole("button", { name: "Details" });

    await userEvent.click(details);
    await act(async () => router.invalidate());
    expect(details).toHaveAttribute("aria-pressed", "true");
    expect(details).toHaveFocus();

    await userEvent.click(screen.getByRole("button", { name: "Hide sidebar" }));
    await act(async () => router.invalidate());
    expect(screen.getByRole("button", { name: "Show sidebar" })).toHaveFocus();
  });

  it("keeps the details that were chosen there while another revision opens", async () => {
    const { id } = commentSaying(said.receipts);

    await openComments(`${briefPath}#comment-${id}`);
    await userEvent.click(screen.getByRole("button", { name: "Details" }));
    await userEvent.click(screen.getByRole("link", { name: /Revision 1/u }));
    await screen.findByText(/^Revision 1 of 2/u);
    expect(screen.getByRole("button", { name: "Details" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});
