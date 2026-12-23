import { screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { issueThreadArchiveFeature } from "@/integrations/identity/types.ts";
import { commentId } from "@/mocks/fixtures/issues-conversation.ts";
import { activity, article } from "@/test/conversation.ts";
import { call, send } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { Me } from "@/integrations/identity/types.ts";

const comments = "/issues/PLAT-31/comments";

describe("issue thread archive", () => {
  it("keeps the existing discussion on an API without thread archiving", async () => {
    const { body: me } = await call<Me>("/me");
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...me,
          features: me.features.filter(
            (feature) => feature !== issueThreadArchiveFeature,
          ),
        }),
      ),
    );
    const { panel } = await activity();
    expect(
      within(panel).queryByRole("group", { name: "Thread status" }),
    ).not.toBeInTheDocument();
    expect(
      within(panel).queryByRole("button", { name: "Archive thread" }),
    ).not.toBeInTheDocument();
    expect(article(panel, "Share it")).toBeVisible();
  });

  it("keeps archive actions for people even when an agent can edit", async () => {
    const { body: me } = await call<Me>("/me");
    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({ ...me, kind: "agent" }),
      ),
    );
    const { panel } = await activity();
    expect(
      within(panel).getByRole("group", { name: "Thread status" }),
    ).toBeVisible();
    expect(
      within(panel).queryByRole("button", { name: "Archive thread" }),
    ).not.toBeInTheDocument();
  });

  it("moves a whole thread and keeps drafts and resolution through restoration", async () => {
    const { user, panel } = await activity("contributor");
    const view = within(panel);
    await user.click(view.getByRole("button", { name: /^People/u }));
    const root = within(article(panel, "Should the stream share"));

    await user.type(
      view.getByRole("textbox", { name: "Add a comment" }),
      "My draft",
    );
    await user.click(root.getByRole("button", { name: "Resolve thread" }));
    await view.findByText("Resolved by Rui Barros");
    const archive = root.getByRole("button", { name: "Archive thread" });
    await waitFor(() => {
      expect(archive).toBeEnabled();
    });
    await user.click(archive);
    await view.findByRole("button", { name: /^People\s*1$/u });
    expect(
      view.queryByText(/Should the stream share/u),
    ).not.toBeInTheDocument();
    await user.click(view.getByRole("button", { name: "Archived" }));
    await view.findByRole("button", { name: "Restore thread" });

    expect(view.getByText("Resolved by Rui Barros")).toBeVisible();
    await user.click(view.getByRole("button", { name: "Restore thread" }));
    await view.findByText("No archived threads.");
    await user.click(view.getByRole("button", { name: "Active" }));
    await view.findByRole("button", { name: /^People\s*2$/u });
    expect(view.getByRole("textbox", { name: "Add a comment" })).toHaveValue(
      "My draft",
    );
    expect(
      within(article(panel, "Should the stream share")).getByRole("button", {
        name: "Reopen thread",
      }),
    ).toBeVisible();
  });

  it("shows both authors, applies filters and offers only restore on archived threads", async () => {
    await send("PATCH", `${comments}/${commentId(1)}`, {
      archived: true,
      version: 1,
    });
    const { user, panel } = await activity();
    const view = within(panel);
    await user.click(view.getByRole("button", { name: "Archived" }));
    await view.findByRole("button", { name: "Restore thread" });
    expect(article(panel, "Should the stream share")).toHaveTextContent(
      "Rui Barros",
    );
    expect(article(panel, "Share it")).toHaveTextContent("Ada Kim");
    expect(
      view.queryByRole("button", { name: /Edit|Reply|Reopen/u }),
    ).not.toBeInTheDocument();
    await expect(axe(panel)).resolves.toHaveNoViolations();
    await user.click(view.getByRole("button", { name: /^Agents\s*0$/u }));
    expect(
      view.getByText("No archived threads match this filter."),
    ).toBeVisible();
  });

  it("opens a linked archived reply for a viewer without offering writes", async () => {
    await send("PATCH", `${comments}/${commentId(1)}`, {
      archived: true,
      version: 1,
    });
    await renderApp(`/issues/PLAT-31#comment-${commentId(2)}`, {
      persona: "viewer",
    });
    const panel = await screen.findByRole("region", { name: "Activity" });
    const view = within(panel);

    await waitFor(() => {
      expect(view.getByRole("button", { name: "Archived" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
    });
    expect(article(panel, "Share it")).toHaveFocus();
    expect(
      view.queryByRole("button", { name: /thread|Reply|Edit/u }),
    ).not.toBeInTheDocument();
    expect(view.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("shows a stale restore, refetches and waits for a new choice", async () => {
    const path = `${comments}/${commentId(4)}`;
    await send("PATCH", path, { archived: true, version: 1 });
    const { user, panel } = await activity();
    const view = within(panel);
    await user.click(view.getByRole("button", { name: "Archived" }));
    const restore = await view.findByRole("button", { name: "Restore thread" });
    const requests: unknown[] = [];

    server.use(
      http.patch(
        `*/api/v1${path}`,
        async ({ request }) => {
          requests.push(await request.json());
          await send("PATCH", path, { archived: false, version: 2 });

          return HttpResponse.json(
            { currentVersion: 3, detail: "The comment version is stale." },
            { status: 409 },
          );
        },
        { once: true },
      ),
    );
    await user.click(restore);
    await expect(view.findByRole("alert")).resolves.toHaveTextContent(
      "Someone else changed this thread",
    );
    expect(requests).toStrictEqual([{ archived: false, version: 2 }]);
    expect(view.getByText("No archived threads.")).toBeVisible();
    await user.click(view.getByRole("button", { name: "Active" }));
    expect(article(panel, "Proxies buffer")).toBeVisible();
  });

  it("leaves active comments available after an archive load fails", async () => {
    const { user, panel } = await activity("viewer");
    const view = within(panel);
    expect(
      view.queryByRole("button", { name: "Archive thread" }),
    ).not.toBeInTheDocument();
    server.use(
      http.get(
        `*/api/v1${comments}`,
        () => new HttpResponse(null, { status: 403 }),
        { once: true },
      ),
    );
    await user.click(view.getByRole("button", { name: "Archived" }));
    await view.findByRole("alert");
    await user.click(view.getByRole("button", { name: "Active" }));
    expect(article(panel, "Proxies buffer")).toBeVisible();
  });
});
