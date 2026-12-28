import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { notificationKeys } from "@/integrations/notifications/keys.ts";
import { notificationSeeds } from "@/mocks/fixtures/notifications.ts";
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

  it("leaves out administrators and people dismissed on this device, as People does", async () => {
    globalThis.localStorage.setItem(
      "subspace.admin.dismissedAccess",
      JSON.stringify(["person-dismissed"]),
    );

    const person = {
      kind: "human",
      initiativeMemberships: [],
      ownedInitiativeIds: [],
      isAdminForAllSignIns: false,
    };

    server.use(
      http.get(usersPath, () =>
        HttpResponse.json({
          items: [
            { ...person, id: "person-waiting", displayName: "Robin Vale" },
            { ...person, id: "person-dismissed", displayName: "Sam Reed" },
            {
              ...person,
              id: "person-admin",
              displayName: "Blair Admin",
              isAdminForAllSignIns: true,
            },
          ],
          nextCursor: null,
        }),
      ),
    );
    await renderApp("/");

    await screen.findByRole("link", { name: /^Awaiting access Robin Vale/u });
    expect(
      screen.getAllByRole("link", { name: /^Awaiting access/u }),
    ).toHaveLength(1);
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

  it("does not call the list empty, or failed, while a source still loads", async () => {
    const held = Promise.withResolvers<undefined>();

    server.use(
      http.get(decisionsPath, async () => {
        await held.promise;

        return empty();
      }),
      http.get(notificationsPath, empty),
    );
    const { services } = await renderApp("/", { persona: "contributor" });

    await screen.findByText("Loading what needs you");
    await waitFor(() => {
      expect(
        services.queryClient.isFetching({ queryKey: notificationKeys.all }),
      ).toBe(0);
    });
    expect(screen.queryByText("Nothing needs you")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    held.resolve(undefined);
    await expect(screen.findByText("Nothing needs you")).resolves.toBeVisible();
    expect(screen.queryByText("Loading what needs you")).toBeNull();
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
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    server.use(http.get(decisionsPath, empty));
    act(() => {
      live.decisionChanged();
    });

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: decisionRow })).toBeNull();
    });
  });

  it("says when it cannot load again after an access change, also on a second visit", async () => {
    server.use(http.get(decisionsPath, broken));
    const { router, services } = await renderApp("/");

    await screen.findByText("The decisions did not load.");
    await act(async () => router.navigate({ to: "/issues/mine" }));
    await act(async () => router.navigate({ to: "/" }));
    await screen.findByText("The decisions did not load.");

    act(() => {
      services.live.announceAccessChanged();
    });

    await screen.findByText("Loading what needs you");
    await expect(
      screen.findByText("The decisions did not load."),
    ).resolves.toBeVisible();
    await waitFor(() => {
      expect(screen.queryByText("Loading what needs you")).toBeNull();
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
