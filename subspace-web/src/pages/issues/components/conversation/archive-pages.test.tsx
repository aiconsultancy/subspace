import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { commentId } from "@/mocks/fixtures/issues-conversation.ts";
import { activity, article } from "@/test/conversation.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Comment } from "@/integrations/issues/types.ts";

const comments = "/issues/PLAT-31/comments";
const rootId = commentId(1);
const replies = `${comments}/${rootId}/replies`;

async function longArchive() {
  await send("PATCH", `${comments}/${rootId}`, { archived: true, version: 1 });

  const { body: roots } = await call<{ items: Comment[] }>(
    `${comments}?archived=true`,
  );

  const { body: answers } = await call<{ items: Comment[] }>(replies);
  const root = roots.items[0];
  const reply = answers.items[0];

  if (!root || !reply) throw new Error("Missing archived thread");

  const state = { cursor: "11" };

  server.use(
    http.get(`*/api/v1${comments}`, ({ request }) => {
      const query = new URL(request.url).searchParams;

      if (query.get("archived") !== "true") return undefined;
      const n = Number(query.get("cursor") ?? 1);

      const item =
        n === 1
          ? { ...root, replyCount: 11 }
          : {
              ...root,
              id: commentId(20 + n),
              body: `Thread ${n}`,
              hasReplies: false,
              replyCount: 0,
            };

      return HttpResponse.json({
        items: [item],
        nextCursor: n < 11 ? String(n + 1) : null,
      });
    }),
    http.get(`*/api/v1${replies}`, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");

      if (cursor === "replacement")
        return HttpResponse.json({
          items: [
            {
              ...reply,
              id: commentId(65),
              body: "Updated answer",
              actualAuthor: { ...reply.actualAuthor, kind: "agent" },
            },
          ],
          nextCursor: null,
        });

      const n = Number(cursor ?? 1);

      const item =
        n === 11
          ? reply
          : { ...reply, id: commentId(40 + n), body: `Answer ${n}` };

      return HttpResponse.json({
        items: [item],
        nextCursor: n === 10 ? state.cursor : n < 11 ? String(n + 1) : null,
      });
    }),
  );

  return state;
}

describe("archive continuation", () => {
  it("links to the latest root and reply in newest-first order after loading page eleven independently", async () => {
    await longArchive();
    const { user, panel } = await activity("viewer");
    const view = within(panel);
    await user.click(view.getByRole("button", { name: "Archived" }));
    await view.findByText("Thread 10");
    expect(view.getByText("Answer 10")).toBeVisible();
    expect(view.queryByText("Thread 11")).not.toBeInTheDocument();
    expect(view.queryByText(/Share it/u)).not.toBeInTheDocument();
    await user.click(
      view.getByRole("button", { name: "Load more archived threads" }),
    );
    await view.findByText("Thread 11");
    await user.click(view.getByRole("button", { name: "Oldest first" }));
    await user.click(view.getByRole("button", { name: "Newest first" }));
    expect(view.queryByText(/Share it/u)).not.toBeInTheDocument();
    await user.click(
      view.getByRole("link", { name: "Latest archived thread" }),
    );
    await waitFor(() => {
      expect(article(panel, "Thread 11")).toHaveFocus();
    });
    await user.click(view.getByRole("button", { name: "Load more replies" }));
    await view.findByText(/Share it/u);
    await user.click(view.getByRole("link", { name: "Latest reply" }));
    await waitFor(() => {
      expect(article(panel, "Share it")).toHaveFocus();
    });
    expect(view.getByText("Answer 1")).toBeVisible();
  });

  it("drops a stale continuation on refresh and filters the replacement by its author", async () => {
    const state = await longArchive();
    const { user, panel, services } = await activity("viewer");
    const view = within(panel);
    await user.click(view.getByRole("button", { name: "Archived" }));
    await user.click(
      await view.findByRole("button", { name: "Load more replies" }),
    );
    await view.findByText(/Share it/u);
    state.cursor = "replacement";
    await act(async () => services.queryClient.invalidateQueries());
    const more = await view.findByRole("button", { name: "Load more replies" });
    expect(view.queryByText(/Share it/u)).not.toBeInTheDocument();
    expect(view.getByText("Answer 10")).toBeVisible();
    await user.click(more);
    await view.findByText("Updated answer");
    await user.click(view.getByRole("button", { name: /^Agents\s*1$/u }));
    expect(view.getByText("Updated answer")).toBeVisible();
    expect(view.getByText("Answer 1")).toBeVisible();
  });

  it("removes loaded continuations when the thread is restored", async () => {
    await longArchive();
    const { user, panel } = await activity();
    const view = within(panel);
    await user.click(view.getByRole("button", { name: "Archived" }));
    await user.click(
      await view.findByRole("button", { name: "Load more replies" }),
    );
    await view.findByText(/Share it/u);
    // Return to the writable fixture for the restore and its refresh.
    server.resetHandlers();
    await user.click(
      within(article(panel, "Should the stream share")).getByRole("button", {
        name: "Restore thread",
      }),
    );
    await view.findByText("No archived threads.");
    expect(view.queryByText("Answer 10")).not.toBeInTheDocument();
    await user.click(view.getByRole("button", { name: "Active" }));
    await view.findByText(/Share it/u);
    expect(view.queryByText("Answer 10")).not.toBeInTheDocument();
  });

  it("stops offering a continuation that no longer exists", async () => {
    await longArchive();
    const { user, panel } = await activity("viewer");
    const view = within(panel);
    await user.click(view.getByRole("button", { name: "Archived" }));
    const more = await view.findByRole("button", { name: "Load more replies" });
    server.use(
      http.get(
        `*/api/v1${replies}`,
        () => new HttpResponse(null, { status: 404 }),
        { once: true },
      ),
    );
    await user.click(more);

    await waitFor(() => expect(more).not.toBeInTheDocument());
    expect(
      view.queryByRole("button", { name: "Retry loading replies" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the first ten pages available when a reply continuation needs a retry", async () => {
    await longArchive();
    const { user, panel } = await activity("viewer");
    const view = within(panel);
    await user.click(view.getByRole("button", { name: "Archived" }));
    const more = await view.findByRole("button", { name: "Load more replies" });
    server.use(
      http.get(
        `*/api/v1${replies}`,
        () => new HttpResponse(null, { status: 400 }),
        { once: true },
      ),
    );
    await user.click(more);

    const retry = await view.findByRole("button", {
      name: "Retry loading replies",
    });

    expect(view.getByText("Answer 10")).toBeVisible();
    await user.click(retry);
    await view.findByText(/Share it/u);
    expect(view.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps a linked reply outside the first batch visible exactly once as the archive catches up", async () => {
    await longArchive();
    const user = userEvent.setup();
    await renderApp(`/issues/PLAT-31#comment-${commentId(2)}`, {
      persona: "viewer",
    });
    const panel = await screen.findByRole("region", { name: "Activity" });
    const view = within(panel);
    await view.findByText(/Share it/u);
    expect(article(panel, "Share it")).toHaveFocus();
    await user.click(view.getByRole("button", { name: "Load more replies" }));
    await user.click(await view.findByRole("link", { name: "Latest reply" }));
    expect(article(panel, "Share it")).toHaveFocus();
    expect(view.getAllByText(/Share it/u)).toHaveLength(1);
    expect(view.getByText("Answer 10")).toBeVisible();
  });
});
