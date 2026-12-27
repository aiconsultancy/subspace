import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { notificationSeeds } from "@/mocks/fixtures/notifications.ts";
import { failNext } from "@/mocks/state.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const decisionsPath = "*/api/v1/decisions";
const notificationsPath = "*/api/v1/notifications";
const usersPath = "*/api/v1/users";
const decisionRow = /^Decision · D-00040-PLAT Keep audit events for 400 days/u;
const mentionRow = /^Mention · PLAT-31 You were mentioned in PLAT-31/u;
const accessRow = /^Awaiting access Tom Okafor/u;

function broken() {
  return new HttpResponse(null, { status: 500 });
}

function empty() {
  return HttpResponse.json({ items: [], nextCursor: null });
}

async function needs() {
  return within(await screen.findByRole("list", { name: "Needs you" }));
}

describe("Needs you", () => {
  it("lists decisions, unread mentions and people awaiting access, newest first", async () => {
    await renderApp("/");

    const list = await needs();
    const mention = await list.findByRole("link", { name: mentionRow });
    const decision = await list.findByRole("link", { name: decisionRow });
    const access = await list.findByRole("link", { name: accessRow });

    expect(decision).toHaveAttribute("href", "/decisions/D-00040-PLAT");
    expect(mention.getAttribute("href")).toMatch(
      /^\/issues\/PLAT-31#comment-/u,
    );
    expect(access).toHaveAttribute("href", "/admin/people");
    expect(
      mention.compareDocumentPosition(decision) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
  });

  it("is the home page, with My issues one click away", async () => {
    const { container, router } = await renderApp("/");

    await expect(
      screen.findByRole("heading", { level: 1, name: "Needs you" }),
    ).resolves.toBeVisible();
    await screen.findByRole("link", { name: decisionRow });
    expect(router.state.location.pathname).toBe("/");
    expect(
      within(screen.getByRole("banner")).getByRole("link", {
        name: "My issues",
      }),
    ).toHaveAttribute("href", "/issues/mine");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("does not ask for people awaiting access unless the person is an administrator", async () => {
    const asked: string[] = [];

    server.use(
      http.get(usersPath, ({ request }) => {
        asked.push(new URL(request.url).search);

        return undefined;
      }),
    );
    await renderApp("/", { persona: "contributor" });

    const list = await needs();

    await list.findByRole("link", { name: mentionRow });
    expect(list.queryByRole("link", { name: /^Awaiting access/u })).toBeNull();
    expect(
      asked.filter((search) => search.includes("membership")),
    ).toStrictEqual([]);
  });

  it("says when nothing waits and points to My issues", async () => {
    server.use(
      http.get(decisionsPath, empty),
      http.get(notificationsPath, empty),
    );

    const { container } = await renderApp("/", { persona: "contributor" });

    await expect(
      screen.findByRole("heading", { name: "Nothing needs you" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByText("New decisions and mentions appear here."),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Go to My issues" }),
    ).toHaveAttribute("href", "/issues/mine");
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("names the sources that did not load, keeps the others and tries again", async () => {
    const user = userEvent.setup();

    server.use(
      http.get(decisionsPath, broken),
      http.get(notificationsPath, broken),
    );

    await renderApp("/");

    await expect(
      screen.findByText("The decisions and mentions did not load."),
    ).resolves.toBeVisible();
    await screen.findByRole("link", { name: accessRow });

    server.resetHandlers();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("link", { name: decisionRow }),
    ).resolves.toBeVisible();
    await expect(
      screen.findByRole("link", { name: mentionRow }),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("does not call the list empty while a source has failed", async () => {
    server.use(
      http.get(decisionsPath, broken),
      http.get(notificationsPath, empty),
    );
    const { container } = await renderApp("/", { persona: "contributor" });

    await expect(
      screen.findByText("The decisions did not load."),
    ).resolves.toBeVisible();
    expect(screen.queryByText("Nothing needs you")).toBeNull();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("leaves mentions out where the inbox is closed", async () => {
    server.use(
      http.get(
        notificationsPath,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get(decisionsPath, empty),
    );
    await renderApp("/", { persona: "contributor" });

    await expect(
      screen.findByText("New decisions appear here."),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the rows and says so when a refresh fails", async () => {
    const { live } = await renderLive("/");

    await screen.findByRole("link", { name: decisionRow });
    server.use(http.get(decisionsPath, broken));
    act(() => {
      live.decisionChanged();
    });

    await expect(
      screen.findByText(/^Showing what was last read/u),
    ).resolves.toBeVisible();
    expect(screen.getByRole("link", { name: decisionRow })).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("takes a decision off the list when it is answered elsewhere", async () => {
    const { live } = await renderLive("/");

    await screen.findByRole("link", { name: decisionRow });
    server.use(http.get(decisionsPath, empty));
    act(() => {
      live.decisionChanged();
    });

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: decisionRow })).toBeNull();
    });
  });

  it("drops decisions at once when access changes", async () => {
    const { services } = await renderApp("/");

    await screen.findByRole("link", { name: decisionRow });
    server.use(http.get(decisionsPath, broken));
    act(() => {
      services.live.announceAccessChanged();
    });

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: decisionRow })).toBeNull();
    });
    await expect(
      screen.findByText("The decisions did not load."),
    ).resolves.toBeVisible();
  });

  it("opens a mention and marks it as read", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/");

    await user.click(await screen.findByRole("link", { name: mentionRow }));

    await expect(
      screen.findByRole("heading", { level: 1, name: "PLAT-31" }),
    ).resolves.toBeVisible();
    expect(router.state.location.hash).toMatch(/^comment-/u);

    await act(async () => router.navigate({ to: "/" }));
    await screen.findByRole("link", { name: decisionRow });
    await waitFor(() => {
      expect(screen.queryByRole("link", { name: mentionRow })).toBeNull();
    });
  });

  it("says when a mention could not be marked as read", async () => {
    const user = userEvent.setup();

    await renderApp("/");
    const mention = await screen.findByRole("link", { name: mentionRow });

    failNext({ status: 403, path: "/notifications/", method: "POST" });
    await user.click(mention);

    await expect(
      screen.findByText("Could not mark the notification as read."),
    ).resolves.toBeVisible();
  });

  it("leaves a document's mention to the Inbox, unread", async () => {
    const user = userEvent.setup();
    const changes: string[] = [];

    server.use(
      http.get(notificationsPath, () =>
        HttpResponse.json({
          items: [
            {
              ...notificationSeeds[0],
              type: "mentioned",
              title: "Release plan",
              relatedEntityType: "DocumentComment",
              issueId: null,
              decisionId: null,
              documentId: "00000000-0000-4000-8000-000000000901",
            },
          ],
          nextCursor: null,
        }),
      ),
      http.post(`${notificationsPath}/*`, ({ request }) => {
        changes.push(request.url);

        return undefined;
      }),
    );

    const { router } = await renderApp("/");

    await user.click(
      await screen.findByRole("link", { name: /^Mention Release plan/u }),
    );

    await expect(
      screen.findByRole("heading", { level: 1, name: "Inbox" }),
    ).resolves.toBeVisible();
    expect(router.state.location.searchStr).toBe("?types=mentioned");
    expect(changes).toStrictEqual([]);
  });

  it("shows five mentions and links to the rest", async () => {
    const seed = notificationSeeds.find(({ type }) => type === "mentioned");

    server.use(
      http.get(notificationsPath, () =>
        HttpResponse.json({
          items: Array.from({ length: 6 }, (_, index) => ({
            ...seed,
            id: `mention-${index}`,
            title: `Mention number ${index}`,
          })),
          nextCursor: null,
        }),
      ),
    );
    await renderApp("/", { persona: "contributor" });

    await expect(
      screen.findByRole("link", { name: "More mentions" }),
    ).resolves.toHaveAttribute("href", "/inbox?types=mentioned");
    expect(
      screen.getAllByRole("link", { name: /Mention number/u }),
    ).toHaveLength(5);
  });
});
