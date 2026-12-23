import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { commentId } from "@/mocks/fixtures/issues-conversation.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { Comment } from "@/integrations/issues/types.ts";

const issue = "/issues/PLAT-3";
const decision = "/decisions/D-00041-PLAT";
const updates = /routine updates?/u;
const roots = issue + "/comments";

async function issuePanel() {
  const panel = await screen.findByRole(
    "region",
    { name: "Activity" },
    { timeout: 4000 },
  );

  await within(panel).findByRole("heading", { name: "Comments" });

  return within(panel);
}

async function fixture() {
  const { body } = await call<{ items: Comment[] }>(roots);
  const update = body.items.find((row) => row.kind === "update");
  const question = body.items.find((row) => row.needsAttention);

  if (!update || !question) throw new Error("Missing progress fixture");

  return { update, question };
}

function replaceRoots(read: () => readonly unknown[]) {
  server.use(
    http.get("*/api/v1/issues/PLAT-3/comments", () =>
      HttpResponse.json({ items: read(), nextCursor: null }),
    ),
  );
}

describe("routine updates", () => {
  it("reveals the same linked post again after leaving a collapsed, filtered run", async () => {
    const link = decision + "#comment-00000000-0000-4000-8000-000000000910";
    const { router } = await renderLive(link);

    const panel = within(
      await screen.findByRole("region", { name: "Comments" }),
    );

    const toggle = await panel.findByRole("button", { name: updates });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    await userEvent.click(toggle);
    await userEvent.click(panel.getByRole("button", { name: /^People/u }));
    expect(
      panel.queryByRole("button", { name: updates }),
    ).not.toBeInTheDocument();

    await act(async () => {
      await router.navigate({ href: decision });
    });
    await panel.findByRole("button", { name: updates });
    await act(async () => {
      await router.navigate({ href: link });
    });
    await waitFor(() => {
      expect(panel.getByRole("button", { name: updates })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(
        panel.getByText("Started the restart test.").closest("article"),
      ).toHaveFocus();
    });
  });

  it("counts attention on an edited status, keeping questions and human replies visible", async () => {
    await renderLive(issue);
    const panel = await issuePanel();
    const status = panel.getByRole("region", { name: "Status threads" });
    expect(status).toHaveTextContent("1 reply");
    expect(status).toHaveTextContent("Needs attention · 1");
    expect(status).toHaveTextContent("queued events arrive in order");
    expect(panel.getByText(/Should we also test/u)).toBeVisible();
    expect(panel.getByRole("button", { name: updates })).toHaveTextContent(
      "All five events arrived in order.",
    );
  });

  it("keeps an expanded mixed run open as new posts arrive on reconnect", async () => {
    const { update, question } = await fixture();

    const next = {
      ...update,
      id: commentId(15),
      createdAt: "2026-12-01T11:30:00Z",
      actualAuthor: question.actualAuthor,
    };

    const items = [update, next];
    replaceRoots(() => items);
    const { live } = await renderLive(issue);
    const panel = await issuePanel();
    await userEvent.click(panel.getByRole("button", { name: /^Agents/u }));
    await userEvent.click(
      panel.getByRole("button", { name: /2 routine updates from 2 agents/u }),
    );
    items.push({
      ...next,
      id: commentId(16),
      createdAt: "2026-12-01T11:32:00Z",
      body: "Newest update",
    });
    act(() => {
      live.reconnect();
    });

    const toggle = await panel.findByRole("button", {
      name: /3 routine updates from 2 agents/u,
    });

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("Newest update");
    expect(panel.getByRole("button", { name: /^Agents/u })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(panel.getAllByRole("article")).toHaveLength(3);
  });

  it("keeps legacy, deleted and attention rows out of single-update summaries", async () => {
    const { update } = await fixture();
    replaceRoots(() => [
      update,
      {
        ...update,
        id: commentId(26),
        kind: undefined,
        needsAttention: undefined,
        body: "Legacy post",
      },
      {
        ...update,
        id: commentId(27),
        needsAttention: undefined,
        body: "Uncertain",
      },
      { ...update, id: commentId(28), deletedAt: update.createdAt, body: "" },
      {
        ...update,
        id: commentId(29),
        needsAttention: true,
        body: "Review requested",
      },
    ]);
    await renderLive(issue);
    const panel = await issuePanel();
    expect(
      panel.getByRole("button", { name: /1 routine update from Lynx/u }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(panel.getByText("Legacy post")).toBeVisible();
    expect(panel.getByText("Uncertain")).toBeVisible();
    expect(panel.getByText("This comment was deleted.")).toBeVisible();
    expect(panel.getByText("Review requested")).toBeVisible();
  });

  it("reveals a linked archived update without restoring or editing it", async () => {
    await send("PATCH", roots + "/" + commentId(9), {
      archived: true,
      version: 1,
    });
    await renderLive(issue + "#comment-" + commentId(9), { persona: "viewer" });
    const panel = await issuePanel();

    const toggle = await panel.findByRole("button", {
      name: /1 routine update/u,
    });

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(panel.getByRole("article")).toHaveFocus();
    expect(panel.getByRole("button", { name: "Archived" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      panel.queryByRole("button", { name: "Restore thread" }),
    ).not.toBeInTheDocument();
  });

  it("locates a targeted reply outside the first pages of an issue", async () => {
    replaceRoots(() => []);
    await renderLive(`${issue}#comment-${commentId(8)}`);
    const panel = await issuePanel();
    const status = await panel.findByRole("region", { name: "Status threads" });
    expect(within(status).getAllByRole("article").at(-1)).toHaveFocus();
  });

  it("groups a complete routine thread and reveals it when a person joins", async () => {
    const { update } = await fixture();
    const root = { ...update, hasReplies: true, replyCount: 1 };

    const replies = [
      {
        ...update,
        id: commentId(31),
        parentCommentId: root.id,
        body: "Progress reply",
      },
    ];

    replaceRoots(() => [root]);
    server.use(
      http.get("*/api/v1/issues/PLAT-3/comments/:root/replies", () =>
        HttpResponse.json({ items: replies, nextCursor: null }),
      ),
    );
    const { live } = await renderLive(issue);
    const panel = await issuePanel();
    expect(
      panel.getByRole("button", { name: /2 routine updates/u }),
    ).toHaveAttribute("aria-expanded", "false");
    root.replyCount = 2;
    replies.push({
      ...update,
      id: commentId(32),
      parentCommentId: root.id,
      body: "Question from a person",
      kind: "comment",
      actualAuthor: { ...update.actualAuthor, kind: "human" },
    });
    act(() => {
      live.reconnect();
    });
    await expect(
      panel.findByText("Question from a person"),
    ).resolves.toBeVisible();
    expect(
      panel.queryByRole("button", { name: updates }),
    ).not.toBeInTheDocument();
  });

  it("refreshes decision updates on reconnect without losing the author filter", async () => {
    const { live } = await renderLive(decision);

    const panel = await screen.findByRole(
      "region",
      { name: "Comments" },
      { timeout: 4000 },
    );

    const view = within(panel);
    await userEvent.click(
      await view.findByRole("button", { name: /^Agents/u }),
    );
    const toggle = await view.findByRole("button", { name: updates });
    await userEvent.click(toggle);
    await send(
      "POST",
      "/decisions/D-00041-PLAT/comments/00000000-0000-4000-8000-000000000910/delete",
      { version: 1 },
    );
    act(() => {
      live.reconnect();
    });
    await waitFor(() => {
      expect(view.getByText("Comment deleted")).toBeVisible();
    });
    expect(view.getByRole("button", { name: /^Agents/u })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(
      view.getByRole("button", { name: /2 routine updates/u }),
    ).toHaveAttribute("aria-expanded", "true");
    await expect(axe(panel)).resolves.toHaveNoViolations();
  });
});
