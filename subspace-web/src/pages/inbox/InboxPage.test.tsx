import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { notificationSeeds } from "@/mocks/fixtures/notifications.ts";
import { failNext } from "@/mocks/state.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const mention = "You were mentioned in PLAT-31";
const reply = "New reply on D-00042-PLAT";
const agent = "Progress on PLAT-31";
const latest = "New comment on WEB-3";
const second = "You were mentioned in D-00023-WEB";
const listEndpoint = "*/api/v1/notifications";

function main() {
  return within(screen.getByRole("main"));
}

describe("Inbox", () => {
  it("shows record identifiers without fetching each issue or decision", async () => {
    const issue = countRequests(
      server.events,
      `/api/v1/issues/${notificationSeeds[0]?.issueId}`,
    );

    const decision = countRequests(
      server.events,
      `/api/v1/decisions/${notificationSeeds[1]?.decisionId}`,
    );

    const { services } = await renderApp("/inbox", { persona: "contributor" });
    await screen.findByRole("link", { name: mention });
    await main().findByText("PLAT-31");
    await main().findByText("D-00042-PLAT");
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect([issue(), decision()]).toStrictEqual([0, 0]);
  });

  it("keeps grouped link filters on the unread rows, count and bulk action", async () => {
    const user = userEvent.setup();
    await renderApp(
      "/inbox?types=mentions,issueAssigned,decisions,issueStateChanged",
      { persona: "contributor" },
    );

    await screen.findByRole("link", { name: mention });
    expect(main().getByRole("link", { name: reply })).toBeVisible();
    expect(main().queryByRole("link", { name: agent })).toBeNull();
    // Eight notifications, about six records.
    expect(main().getAllByRole("listitem")).toHaveLength(6);

    await user.click(
      await screen.findByRole("button", { name: "Mark matching as read (8)" }),
    );
    await screen.findByRole("link", { name: /^Inbox\s*3\s*unread$/u });
    await user.click(main().getByRole("button", { name: "Clear filters" }));
    await main().findByRole("link", { name: agent });
    expect(main().getAllByRole("listitem")).toHaveLength(3);
  });

  it("keeps the filtered view in the URL and marks just the matching set read", async () => {
    const { router, container } = await renderApp("/inbox", {
      persona: "contributor",
    });

    await screen.findByRole("main");
    const user = userEvent.setup();

    await screen.findByRole("link", { name: /^Inbox\s*11\s*unread$/u });
    await main().findByRole("link", { name: mention });
    await user.click(main().getByRole("button", { name: /^People/u }));
    await user.click(main().getByRole("button", { name: /^Mentions/u }));

    const mark = await screen.findByRole("button", {
      name: "Mark matching as read (1)",
    });

    expect(router.state.location.search).toMatchObject({
      from: "people",
      types: "mentioned",
    });
    await waitFor(() => {
      expect(mark).toBeEnabled();
    });
    await user.click(mark);

    await main().findByRole("heading", {
      name: "No notifications match these filters",
    });
    await screen.findByRole("link", { name: /^Inbox\s*10\s*unread$/u });
    expect(
      main().getByRole("button", { name: /^Mentions/u, pressed: true }),
    ).toBeVisible();

    await user.click(main().getByRole("button", { name: /^Everyone/u }));
    await user.click(
      main().getByRole("button", { name: /^Mentions/u, pressed: true }),
    );
    await main().findByRole("link", { name: agent });
    await main().findByRole("link", { name: reply });
    expect(main().queryByRole("link", { name: mention })).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("keeps the row on a refused write, then supports read and unread", async () => {
    await renderApp("/inbox?view=all", { persona: "contributor" });
    await screen.findByRole("main");
    const user = userEvent.setup();

    const mark = await main().findByRole("button", {
      name: `Mark read: ${mention}`,
    });

    failNext({ method: "POST", path: "/notifications/", status: 503 });
    await user.click(mark);
    await main().findByRole("alert");
    await waitFor(() => {
      expect(mark).toBeEnabled();
    });
    expect(mark).toBeVisible();
    await user.click(mark);
    await user.click(
      await main().findByRole("button", { name: `Mark unread: ${mention}` }),
    );
    await main().findByRole("button", { name: `Mark read: ${mention}` });
    await screen.findByRole("link", { name: /^Inbox\s*11\s*unread$/u });
  });

  it("moves focus to the first appended title when Show more disappears", async () => {
    mockFirstPage(latest);
    await renderApp("/inbox", { persona: "contributor" });
    const user = userEvent.setup();

    const more = await screen.findByRole("button", { name: "Show more" });
    const status = main().getByRole("status", { name: "Inbox results" });

    expect(status).toHaveTextContent("Unread. 1 notification shown.");
    more.focus();
    await user.keyboard("{Enter}");

    const firstNew = await main().findByRole("link", { name: second });

    expect(firstNew).toHaveFocus();
    expect(more).not.toBeInTheDocument();
    expect(main().getByRole("link", { name: latest })).toBeVisible();
    expect(status).toHaveTextContent("Unread. 11 notifications shown.");
  });

  it("keeps the button focused through another page and focuses the last title at the end", async () => {
    mockFirstPage();
    await renderApp("/inbox", { persona: "contributor" });
    const user = userEvent.setup();

    const more = await screen.findByRole("button", { name: "Show more" });

    mockRemainingPages();

    more.focus();
    await user.keyboard("{Enter}");
    await main().findByRole("link", { name: reply });
    expect(more).toHaveFocus();
    await user.keyboard("{Enter}");
    await expect(
      main().findByRole("link", { name: "Last one" }),
    ).resolves.toHaveFocus();
  });

  it("leaves focus where the user moved it during loading", async () => {
    mockFirstPage();
    await renderApp("/inbox", { persona: "contributor" });
    const user = userEvent.setup();

    const more = await screen.findByRole("button", { name: "Show more" });
    const held = Promise.withResolvers<void>();

    server.use(
      http.get(listEndpoint, async () => {
        await held.promise;

        return HttpResponse.json({
          items: [notificationSeeds[1]],
          nextCursor: null,
        });
      }),
    );

    await user.click(more);
    expect(more).toHaveFocus();
    expect(more).toHaveAttribute("aria-disabled", "true");
    const original = main().getByRole("link", { name: mention });

    original.focus();
    held.resolve();
    await main().findByRole("link", { name: reply });
    expect(original).toHaveFocus();
  });

  it("announces active filters and distinguishes no matches from an empty Inbox", async () => {
    await renderApp(
      "/inbox?view=all&from=agents&important=true&types=issueAssigned",
      { persona: "contributor" },
    );

    await screen.findByRole("heading", {
      name: "No notifications match these filters",
    });
    expect(
      main().getByRole("status", { name: "Inbox results" }),
    ).toHaveTextContent(
      "All, Agents, Important, Assignments. 0 notifications shown.",
    );
    expect(main().getByText(/Change or clear the filters/u)).toBeVisible();
  });

  it("explains an empty unfiltered Inbox", async () => {
    server.use(
      http.get(listEndpoint, () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await renderApp("/inbox", { persona: "contributor" });
    await screen.findByRole("heading", { name: "No unread notifications" });
    expect(main().getByText(/Choose All/u)).toBeVisible();
    await userEvent.setup().click(main().getByRole("button", { name: "All" }));
    await screen.findByRole("heading", { name: "No notifications" });
    expect(main().getByText(/New notifications/u)).toBeVisible();
  });

  it("opens a decision and focuses the reply inside its expanded thread", async () => {
    await renderApp("/inbox", { persona: "contributor" });

    await screen.findByRole("main");
    await userEvent
      .setup()
      .click(await main().findByRole("link", { name: reply }));
    await screen.findByRole("heading", { name: "D-00042-PLAT", level: 1 });

    const comment = await main().findByText(
      /^No\. It gets the next token a day before the old one ends\./u,
    );

    expect(comment.closest("article")).toHaveFocus();
    await screen.findByRole("link", { name: /^Inbox\s*10\s*unread$/u });
  });

  it("opens an issue and focuses an agent-only comment from its link", async () => {
    await renderApp("/inbox?from=agents", { persona: "contributor" });

    await screen.findByRole("main");
    await userEvent
      .setup()
      .click(await main().findByRole("link", { name: agent }));
    await screen.findByRole("heading", { name: "PLAT-31", level: 1 });

    const comment = await main().findByText(
      "The stream now sends a keepalive every 15 seconds. Ready for review.",
    );

    expect(comment.closest("article")).toHaveFocus();
  });

  it("shows a document's notification when the document changes", async () => {
    const { live } = await renderLive("/inbox", { persona: "contributor" });
    await screen.findByRole("main");

    await main().findByRole("link", { name: mention });
    server.use(
      http.get(listEndpoint, () =>
        HttpResponse.json({
          items: [
            {
              ...notificationSeeds[0],
              type: "documentCommentAdded",
              title: "Release plan",
              relatedEntityType: "DocumentComment",
              issueId: null,
              documentId: "00000000-0000-4000-8000-000000000901",
            },
          ],
          nextCursor: null,
        }),
      ),
    );

    act(() => {
      live.documentChanged("document-1");
    });

    const row = within(await main().findByRole("listitem"));

    expect(row.getByRole("link", { name: "Release plan" })).toBeVisible();
    expect(row.getByText("Document", { exact: true })).toBeVisible();
    expect(row.getByText("Document comments")).toBeVisible();
  });

  it("refreshes on an issue update and drops data the API refuses", async () => {
    const { live } = await renderLive("/inbox", { persona: "contributor" });
    await screen.findByRole("main");

    await main().findByRole("link", { name: mention });
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    await screen.findByRole("link", { name: /^Inbox\s*11\s*unread$/u });
    server.use(
      http.get(`${listEndpoint}/unread-counts`, () =>
        HttpResponse.json({}, { status: 404 }),
      ),
      http.get(listEndpoint, () =>
        HttpResponse.json({ title: "Not allowed" }, { status: 403 }),
      ),
    );

    act(() => {
      live.change("PLAT", "fixture", "PLAT-31");
    });
    await main().findByRole("heading", { name: "Not allowed" });
    expect(main().queryByRole("list", { name: "Notifications" })).toBeNull();
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: /^Inbox/u })).toBeNull();
    });
  });
});

function mockFirstPage(title = mention) {
  const items = notificationSeeds.filter((item) => item.title === title);

  server.use(
    http.get(
      listEndpoint,
      () => HttpResponse.json({ items, nextCursor: "1" }),
      { once: true },
    ),
  );
}

function mockRemainingPages() {
  server.use(
    http.get(listEndpoint, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor");

      if (cursor === "1")
        return HttpResponse.json({
          items: [notificationSeeds[1]],
          nextCursor: "2",
        });

      return HttpResponse.json({
        items: [
          {
            ...notificationSeeds[2],
            title: "Last one",
          },
        ],
        nextCursor: null,
      });
    }),
  );
}
