import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { notificationSeeds } from "@/mocks/fixtures/notifications.ts";
import { failNext } from "@/mocks/state.ts";
import { renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const decisionsPath = "*/api/v1/decisions";
const notificationsPath = "*/api/v1/notifications";
const decisionRow = /^Decision · D-00040-PLAT Keep audit events for 400 days/u;
const mentionRow = /^Mention · PLAT-31 You were mentioned in PLAT-31/u;

const documentComment = notificationSeeds.find(
  ({ type }) => type === "documentCommentAdded",
);

function empty() {
  return HttpResponse.json({ items: [], nextCursor: null });
}

/** The addresses of the notification writes, which still go through. */
function recordWrites() {
  const urls: string[] = [];

  server.use(
    http.post(`${notificationsPath}/*`, ({ request }) => {
      urls.push(request.url);

      return undefined;
    }),
  );

  return urls;
}

/** The browser opens the new tab; the page hears only this. */
function middleClick(link: HTMLElement) {
  fireEvent(link, new MouseEvent("auxclick", { button: 1, bubbles: true }));
}

describe("mentions in Needs you", { timeout: 30_000 }, () => {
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

  it("keeps a mention unread and says why when its record does not open", async () => {
    const user = userEvent.setup();
    const writes = recordWrites();

    server.use(
      http.get(
        "*/api/v1/issues/*",
        () => new HttpResponse(null, { status: 404 }),
      ),
    );
    const { router } = await renderApp("/");

    const mention = await screen.findByRole("link", {
      name: mentionRow,
    });

    await user.click(mention);

    await expect(screen.findByRole("alert")).resolves.toHaveTextContent(
      /^This linked record isn’t available/u,
    );
    expect(writes).toStrictEqual([]);
    expect(router.state.location.pathname).toBe("/");
    expect(mention).toBeVisible();
  });

  it("marks a mention as read when it opens in a new tab, but not on Alt+click", async () => {
    const writes = recordWrites();
    const { router } = await renderApp("/");
    const mention = await screen.findByRole("link", { name: mentionRow });

    const left: boolean[] = [];

    // What the page leaves to the browser, which jsdom cannot do.
    globalThis.addEventListener(
      "click",
      (event) => {
        left.push(!event.defaultPrevented);
        event.preventDefault();
      },
      { once: true },
    );
    fireEvent.click(mention, { altKey: true });
    expect(left).toStrictEqual([true]);

    middleClick(mention);

    await waitFor(() => {
      expect(mention).not.toBeInTheDocument();
    });
    expect(writes).toHaveLength(1);
    expect(router.state.location.pathname).toBe("/");
  });

  it("moves focus to the next row when the focused mention goes, then to the page", async () => {
    const writes = recordWrites();
    const [seed] = notificationSeeds;

    // Each write takes the first one off the list.
    server.use(
      http.get(notificationsPath, () =>
        HttpResponse.json({
          items: [
            { ...seed, id: "first", title: "First mention" },
            {
              ...seed,
              id: "second",
              title: "Second mention",
              createdAt: "2026-01-01T09:00:00Z",
            },
          ].slice(writes.length),
          nextCursor: null,
        }),
      ),
      http.get(decisionsPath, empty),
    );
    await renderApp("/", { persona: "viewer" });
    const first = await screen.findByRole("link", { name: /First mention/u });
    const second = screen.getByRole("link", { name: /Second mention/u });

    first.focus();
    middleClick(first);
    await waitFor(() => {
      expect(second).toHaveFocus();
    });

    middleClick(second);
    await screen.findByText("Nothing needs you");
    expect(screen.getByRole("main")).toHaveFocus();
  });

  it("opens a document's mention, and marks it as read", async () => {
    const user = userEvent.setup();
    const changes = recordWrites();

    server.use(
      http.get(notificationsPath, () =>
        HttpResponse.json({
          items: [
            {
              ...documentComment,
              type: "mentioned",
              body: "Jane Adeyemi mentioned you.",
            },
          ],
          nextCursor: null,
        }),
      ),
    );

    const { router } = await renderApp("/");

    await user.click(
      await screen.findByRole("link", {
        name: /^Mention · Document Customer portal brief/u,
      }),
    );

    await expect(
      screen.findByRole("article", { name: "Customer portal brief" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toBe(
      `/projects/WEB/documents/${documentComment?.documentId}`,
    );
    expect(router.state.location.hash).toBe(
      `comment-${documentComment?.commentId}`,
    );
    expect(changes).toHaveLength(1);
  });

  it("leaves mentions out where the inbox is closed", async () => {
    server.use(
      http.get(
        notificationsPath,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get(decisionsPath, empty),
    );
    await renderApp("/", { persona: "viewer" });

    await expect(
      screen.findByText("New decisions appear here."),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not call a closed inbox failed while it is read again, and lists it once it opens", async () => {
    const held = Promise.withResolvers<undefined>();
    let reads = 0;

    server.use(
      http.get(
        notificationsPath,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get(decisionsPath, empty),
    );
    const { live, router } = await renderLive("/", { persona: "viewer" });

    await screen.findByText("New decisions appear here.");
    // The menu's Inbox entry passes live events on to the inbox.
    await screen.findByRole("link", { name: /^Inbox/u });
    server.resetHandlers();
    server.use(
      http.get(decisionsPath, empty),
      http.get(notificationsPath, async () => {
        reads += 1;
        await held.promise;

        return undefined;
      }),
    );
    act(() => {
      live.decisionChanged();
    });
    await waitFor(() => {
      expect(reads).toBe(1);
    });
    expect(screen.getByText("New decisions appear here.")).toBeVisible();

    // The page opens again while the answer is still out.
    await act(async () => router.navigate({ to: "/decisions" }));
    await act(async () => router.navigate({ to: "/" }));
    expect(screen.queryByRole("alert")).toBeNull();

    server.resetHandlers();
    held.resolve(undefined);
    await expect(
      screen.findByRole("link", { name: mentionRow }),
    ).resolves.toBeVisible();
  });
});
