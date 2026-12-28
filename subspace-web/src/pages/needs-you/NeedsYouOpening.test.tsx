import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import {
  linkedDecision,
  notificationSeeds,
} from "@/mocks/fixtures/notifications.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

const notificationsPath = "*/api/v1/notifications";
const issueRow = /First mention/u;
const decisionRow = /Second mention/u;

let releaseIssue: () => void;
let releaseDecision: () => void;
let writes: string[];

function hold(path: string) {
  const { promise, resolve } = Promise.withResolvers<undefined>();

  server.use(
    http.get(path, async () => {
      await promise;

      return undefined;
    }),
  );

  return () => {
    resolve(undefined);
  };
}

function busyRows() {
  return within(screen.getByRole("list", { name: "Needs you" })).queryAllByRole(
    "listitem",
    { busy: true },
  );
}

/** A Ctrl+click, and whether the page left it to the browser, which opens the tab. */
function clickForNewTab(link: HTMLElement) {
  let left = false;

  globalThis.addEventListener(
    "click",
    (event) => {
      left = !event.defaultPrevented;
      event.preventDefault();
    },
    { once: true },
  );
  fireEvent.click(link, { ctrlKey: true });

  return left;
}

describe("while a mention opens in Needs you", { timeout: 30_000 }, () => {
  /** Two mentions, whose issue and decision do not load before they are released. */
  beforeEach(() => {
    const [mention] = notificationSeeds;
    writes = [];
    releaseIssue = hold("*/api/v1/issues/:id");
    releaseDecision = hold("*/api/v1/decisions/:id");

    const items = [
      { ...mention, id: "first", title: "First mention" },
      {
        ...mention,
        id: "second",
        title: "Second mention",
        issueId: null,
        decisionId: linkedDecision,
      },
    ];

    server.use(
      http.get(notificationsPath, () =>
        HttpResponse.json({
          items: items.filter(({ id }) => !writes.includes(id)),
          nextCursor: null,
        }),
      ),
      http.post(`${notificationsPath}/:id/read`, ({ params }) => {
        writes.push(String(params["id"]));

        return new HttpResponse(null, { status: 204 });
      }),
    );
  });

  it("marks its row as busy, and lets another open in a new tab too", async () => {
    await renderApp("/");
    const first = await screen.findByRole("link", { name: issueRow });

    expect(clickForNewTab(first)).toBe(true);
    await waitFor(() => {
      expect(busyRows()).toHaveLength(1);
    });
    expect(
      clickForNewTab(screen.getByRole("link", { name: decisionRow })),
    ).toBe(true);
    await waitFor(() => {
      expect(busyRows()).toHaveLength(2);
    });

    releaseDecision();
    releaseIssue();
    await waitFor(() => {
      expect(writes.toSorted()).toStrictEqual(["first", "second"]);
    });
  });

  it("goes to the last one clicked, and leaves the other unread", async () => {
    const user = userEvent.setup();
    const { router } = await renderApp("/");

    await user.click(await screen.findByRole("link", { name: issueRow }));
    await user.click(screen.getByRole("link", { name: decisionRow }));

    releaseIssue();
    await waitFor(() => {
      expect(busyRows()).toHaveLength(1);
    });
    expect(router.state.location.pathname).toBe("/");

    releaseDecision();
    await expect(
      screen.findByRole("heading", { level: 1, name: "D-00042-PLAT" }),
    ).resolves.toBeVisible();
    expect(writes).toStrictEqual(["second"]);
  });

  it.each([
    ["here", (link: HTMLElement) => fireEvent.click(link)],
    ["in a new tab", clickForNewTab],
  ])(
    "goes to one that is clicked again after another, when it first opened %s",
    async (_, open) => {
      const { router } = await renderApp("/");
      const first = await screen.findByRole("link", { name: issueRow });

      open(first);
      fireEvent.click(screen.getByRole("link", { name: decisionRow }));
      await waitFor(() => {
        expect(busyRows()).toHaveLength(2);
      });
      fireEvent.click(first);

      releaseDecision();
      await waitFor(() => {
        expect(busyRows()).toHaveLength(1);
      });
      expect(router.state.location.pathname).toBe("/");

      releaseIssue();
      await expect(
        screen.findByRole("heading", { level: 1, name: "PLAT-31" }),
      ).resolves.toBeVisible();
      expect(writes).not.toContain("second");
    },
  );

  it("still goes to one that is then opened in a new tab too", async () => {
    await renderApp("/");
    const first = await screen.findByRole("link", { name: issueRow });

    fireEvent.click(first);
    expect(clickForNewTab(first)).toBe(true);

    releaseIssue();
    await expect(
      screen.findByRole("heading", { level: 1, name: "PLAT-31" }),
    ).resolves.toBeVisible();
  });

  it.each([
    ["marks one in a new tab as read", clickForNewTab, ["first"]],
    [
      "does not come back for one clicked here",
      (link: HTMLElement) => fireEvent.click(link),
      [],
    ],
  ])("%s after the person left the page", async (_, open, read) => {
    const user = userEvent.setup();
    const { router, services } = await renderApp("/");

    open(await screen.findByRole("link", { name: issueRow }));
    await user.click(
      within(screen.getByRole("banner")).getByRole("link", {
        name: "My issues",
      }),
    );
    await screen.findByRole("heading", { level: 1, name: "My issues" });
    expect(services.queryClient.isMutating()).toBe(1);

    releaseIssue();
    await waitFor(() => {
      expect(services.queryClient.isMutating()).toBe(0);
    });
    expect(writes).toStrictEqual(read);
    expect(router.state.location.pathname).toBe("/issues/mine");
  });

  it("says why on the row when a new tab's record does not open, until it is clicked again", async () => {
    server.use(
      http.get(
        "*/api/v1/issues/:id",
        () => new HttpResponse(null, { status: 404 }),
      ),
    );
    await renderApp("/");
    const first = await screen.findByRole("link", { name: issueRow });

    clickForNewTab(first);

    const alert = await screen.findByRole("alert");

    expect(first.closest("li")).toContainElement(alert);
    expect(alert).toHaveTextContent(/^This linked record isn’t available/u);
    expect(writes).toStrictEqual([]);

    hold("*/api/v1/issues/:id");
    fireEvent.click(first);
    await waitFor(() => {
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
