import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cachedProjectDirectory,
  liveProjectKeys,
} from "@/integrations/projects/directory.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { Me } from "@/integrations/identity/types.ts";

async function findBar() {
  return within(await screen.findByRole("navigation", { name: "Shortcuts" }));
}

const projectsOf = ({
  queryClient,
}: Awaited<ReturnType<typeof renderLive>>["services"]) =>
  liveProjectKeys(cachedProjectDirectory(queryClient) ?? []);

/**
 * The open decisions the API counts for the person; it counts 500 for
 * everyone. The result is whose were asked for, request by request.
 */
function serveCounts(assignedToMe: () => number) {
  const asked: ("everyone" | "me")[] = [];

  server.use(
    http.get("*/api/v1/decisions/counts", ({ request }) => {
      const mine =
        new URL(request.url).searchParams.get("assignedToMe") === "true";

      const proposed = mine ? assignedToMe() : 500;

      asked.push(mine ? "me" : "everyone");

      return HttpResponse.json({
        proposed,
        accepted: 40,
        rejected: 0,
        superseded: 0,
        withdrawn: 0,
        total: proposed + 40,
      });
    }),
  );

  return asked;
}

describe("the bottom bar", () => {
  // The test DOM has no media queries. The shell asks for one: a phone's width.
  beforeEach(() => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(max-width: 640px)",
      addEventListener: vi.fn<() => void>(),
      removeEventListener: vi.fn<() => void>(),
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("holds the pages, Search and Menu, with what waits on the person", async () => {
    serveCounts(() => 3);
    server.use(
      http.get("*/api/v1/notifications/unread-counts", () =>
        HttpResponse.json({ total: 7, groups: [] }),
      ),
    );

    const { container } = await renderLive("/inbox");

    const bar = await findBar();

    await bar.findByText("unread");
    await bar.findByText("waiting for you");

    expect(
      bar.getAllByRole("listitem").map((entry) => entry.textContent),
    ).toStrictEqual([
      "My issues",
      "Inbox7 unread",
      "Decisions3 waiting for you",
      "Search",
      "Menu",
    ]);
    expect(
      bar
        .getAllByRole("link", { current: "page" })
        .map((link) => link.textContent),
    ).toStrictEqual(["Inbox7 unread"]);
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("leaves out Inbox and Search for someone who cannot use them", async () => {
    const { body: me } = await call<Me>("/me");

    server.use(
      http.get("*/api/v1/me", () =>
        HttpResponse.json({
          ...me,
          features: me.features.filter((name) => name !== "globalSearch"),
        }),
      ),
      http.get("*/api/v1/notifications/unread-counts", () =>
        HttpResponse.json({ status: 403, title: "Forbidden" }, { status: 403 }),
      ),
    );
    await renderLive("/issues/mine");

    const bar = await findBar();

    await waitFor(() => {
      expect(
        bar
          .getAllByRole("listitem")
          .map((entry) => entry.textContent.replace(/\d.*$/u, "")),
      ).toStrictEqual(["My issues", "Decisions", "Menu"]);
    });
    expect(
      screen.queryByRole("button", { name: "Search workspace" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the count of decisions current, and short", async () => {
    let waiting = 2;

    serveCounts(() => waiting);

    const { live } = await renderLive("/issues/mine");
    const bar = await findBar();
    const decisions = await bar.findByRole("link", { name: /^Decisions/u });

    await waitFor(() => {
      expect(decisions).toHaveTextContent("Decisions2 waiting for you");
    });

    waiting = 120;
    act(() => {
      live.decisionChanged();
    });
    await waitFor(() => {
      expect(decisions).toHaveTextContent("Decisions99+ waiting for you");
    });

    waiting = 0;
    act(() => {
      live.decisionChanged();
    });
    await waitFor(() => {
      expect(decisions).toHaveTextContent(/^Decisions$/u);
    });
  });

  it("follows every project that its count is of, on the page of one", async () => {
    serveCounts(() => 2);
    const { live, services } = await renderLive("/projects/PLAT");

    await (await findBar()).findByText("waiting for you");

    const counted = projectsOf(services);

    expect(counted.size).toBeGreaterThan(1);
    await waitFor(() => {
      expect(new Set(live.watched())).toStrictEqual(counted);
    });
  });

  it("leaves the open project on the stream when there are too many to follow", async () => {
    const { body } = await call<{ items: readonly object[] }>("/projects");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const more = body.items.slice(0, 1).flatMap((project) =>
      Array.from({ length: 70 }, (_, index) => ({
        ...project,
        id: `project-${String(index)}`,
        key: `A${String(index)}`,
      })),
    );

    serveCounts(() => 2);
    server.use(
      http.get("*/api/v1/projects", () =>
        HttpResponse.json({
          items: [...more, ...body.items],
          nextCursor: null,
        }),
      ),
    );
    const { live } = await renderLive("/projects/PLAT");

    await (await findBar()).findByText("waiting for you");
    await waitFor(() => {
      expect(live.watched()).toHaveLength(64);
    });
    expect(live.watched()).toContain("PLAT");
    warn.mockRestore();
  });

  it("says on the Decisions page what its count is of, and shows just those", async () => {
    const user = userEvent.setup();

    serveCounts(() => 3);

    const { router } = await renderLive("/decisions");

    const waiting = await screen.findByRole("button", {
      name: "3 waiting for you",
      pressed: false,
    });

    await user.click(waiting);
    await waitFor(() => {
      expect(waiting).toHaveAttribute("aria-pressed", "true");
    });
    expect(router.state.location.searchStr).toBe("?assignedToMe=true");
    expect(waiting).toHaveFocus();

    await user.click(waiting);
    await waitFor(() => {
      expect(waiting).toHaveAttribute("aria-pressed", "false");
    });
    expect(router.state.location.searchStr).toBe("");
  });

  it.each(["&status=accepted", "&q=tokens", "&maker=agent"])(
    "offers what waits while the list is narrowed otherwise, as by %s",
    async (narrowed) => {
      const user = userEvent.setup();

      serveCounts(() => 3);

      const { router } = await renderLive(
        `/decisions?assignedToMe=true${narrowed}`,
      );

      await user.click(
        await screen.findByRole("button", {
          name: "3 waiting for you",
          pressed: false,
        }),
      );
      await expect(
        screen.findByRole("button", {
          name: "3 waiting for you",
          pressed: true,
        }),
      ).resolves.toBeVisible();
      expect(router.state.location.searchStr).toBe("?assignedToMe=true");
    },
  );

  it("keeps the button, with focus, once nothing waits any more", async () => {
    const user = userEvent.setup();
    let waiting = 1;

    serveCounts(() => waiting);

    const { live } = await renderLive("/decisions");

    const button = await screen.findByRole("button", {
      name: "1 waiting for you",
    });

    await user.click(button);
    waiting = 0;
    act(() => {
      live.decisionChanged();
    });
    await waitFor(() => {
      expect(button).toHaveAccessibleName("0 waiting for you");
    });
    expect(button).toHaveFocus();
  });

  it("clears the count when the person's access changes", async () => {
    serveCounts(() => 3);

    const { live } = await renderLive("/issues/mine");
    const bar = await findBar();

    await bar.findByText("waiting for you");
    // The stream connects again as the page says what it watches.
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    server.use(
      http.get("*/api/v1/decisions/counts", () =>
        HttpResponse.json({ status: 500, title: "Down" }, { status: 500 }),
      ),
    );
    act(() => {
      live.accessChanged();
    });
    await waitFor(() => {
      expect(bar.queryByText("waiting for you")).not.toBeInTheDocument();
    });
  });

  it.each(["/decisions?project=PLAT", "/projects/PLAT/decisions"])(
    "keeps the count of every project off %s",
    async (path) => {
      serveCounts(() => 3);
      await renderLive(path);

      const bar = await findBar();
      await bar.findByText("waiting for you");
      await screen.findByRole("region", { name: "Decision log" });
      expect(
        screen.queryByRole("button", { name: /waiting for you$/u }),
      ).not.toBeInTheDocument();
    },
  );

  it("asks again for its own count and the page's, once each", async () => {
    const asked = serveCounts(() => 3);
    const { live, services } = await renderLive("/decisions");
    const bar = await findBar();

    // The page's counts are read again when its live stream opens.
    const settled = async () =>
      waitFor(() => {
        expect(services.queryClient.isFetching()).toBe(0);
      });

    await bar.findByText("waiting for you");
    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    await settled();

    const before = asked.length;

    act(() => {
      live.decisionChanged();
    });
    await waitFor(() => {
      expect(asked.length).toBeGreaterThan(before);
    });
    await settled();

    expect(asked.slice(before).toSorted()).toStrictEqual(["everyone", "me"]);
  });

  it("opens the one drawer and the one palette, and has focus back after", async () => {
    const user = userEvent.setup();

    await renderLive("/issues/mine");
    await findBar();

    const menu = screen.getByRole("button", { name: "Open menu" });

    expect(menu).toHaveAttribute("aria-expanded", "false");
    await user.click(menu);
    expect(screen.getByRole("button", { name: "Close menu" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(menu).toHaveFocus();

    const search = screen.getByRole("button", { name: "Search workspace" });

    await user.click(search);
    await expect(
      screen.findByRole("dialog", { name: "Global search" }),
    ).resolves.toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(search).toHaveFocus();
    });
  });

  it("has focus back after an action chosen in search", async () => {
    const user = userEvent.setup();

    await renderLive("/issues/mine");
    await findBar();

    const search = screen.getByRole("button", { name: "Search workspace" });

    await user.click(search);
    await user.click(await screen.findByRole("option", { name: "New issue" }));
    await expect(
      screen.findByRole("dialog", { name: "New issue" }),
    ).resolves.toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(search).toHaveFocus();
    });
  });
});

describe("a wide screen", () => {
  it("does not read the bar's count", async () => {
    const asked = serveCounts(() => 3);
    const { live, services } = await renderLive("/decisions");

    await waitFor(() => {
      expect(live.watched()).toContain("PLAT");
    });
    act(() => {
      live.decisionChanged();
    });
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });

    expect(asked).not.toContain("me");
  });
});
