import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

import type { DecisionPage } from "@/integrations/decisions/types.ts";

const endpoint = "*/api/v1/decisions";
const heading = /^Open decisions/u;

const panel = () => screen.getByRole("region", { name: heading });

type Decisions = DecisionPage["items"];

const hrefs = (items: Decisions) =>
  items.map(
    ({ identifier }) => `/decisions/${identifier}?project=PLAT&projectLog=true`,
  );

const shown = () =>
  within(panel())
    .getAllByRole("link", { name: /^D-/u })
    .map((link) => link.getAttribute("href"));

/** The project's open decisions, as the API lists them. */
async function listed() {
  const { body } = await call<DecisionPage>(
    "/decisions?project=PLAT&status=proposed",
  );

  return body.items;
}

/** This many open decisions, whatever the sample data has. */
async function make(count: number): Promise<Decisions> {
  const items = await listed();

  return Array.from({ length: count }).flatMap((_, index) =>
    items.slice(0, 1).map((item) => ({
      ...item,
      id: `made-${String(index)}`,
      identifier: `D-${String(90_009 - index)}-PLAT`,
    })),
  );
}

/** Every read of the decisions gets these until the test says otherwise. */
function answer(items: Decisions, nextCursor: string | null = null) {
  server.use(
    http.get(endpoint, () => HttpResponse.json({ items, nextCursor })),
  );
}

/** Every read of the decisions fails until the test says otherwise. */
function failReads() {
  server.use(
    http.get(endpoint, () =>
      HttpResponse.json({ detail: "Failed." }, { status: 503 }),
    ),
  );
}

/**
 * Opens the overview and waits for the refresh that follows once the live
 * stream has opened again to watch the project. After that, only the
 * test's own event or click reads the decisions again.
 */
async function openSettled() {
  const { live, services } = await renderLive("/projects/PLAT");
  let reopened = false;

  services.live.subscribe((event) => {
    reopened ||= event.type === "ready" && event.reconnected;
  });
  await waitFor(() => {
    expect(reopened).toBe(true);
    expect(live.watched()).toContain("PLAT");
    expect(services.queryClient.isFetching()).toBe(0);
  });

  return live;
}

describe("a project's open decisions", () => {
  it("are read along with the project, not after it", async () => {
    const held = Promise.withResolvers<void>();
    const asked: (string | null)[] = [];

    onTestFinished(() => {
      held.resolve();
    });
    server.use(
      http.get("*/api/v1/projects/PLAT", () => held.promise),
      http.get(endpoint, ({ request }) => {
        asked.push(new URL(request.url).searchParams.get("project"));
      }),
    );
    await renderApp("/projects/PLAT");

    await waitFor(() => {
      expect(asked).toStrictEqual(["PLAT"]);
    });
    expect(screen.getByText("Loading the project")).toBeInTheDocument();
  });

  it("lists what is still proposed in the project, with a link to all of it", async () => {
    const items = await listed();

    await openSettled();

    expect(items).not.toHaveLength(0);
    expect(within(panel()).getByRole("heading")).toHaveTextContent(
      `Open decisions ${String(items.length)}`,
    );
    expect(shown()).toStrictEqual(hrefs(items.slice(0, 5)));
    expect(
      within(panel()).getByRole("link", { name: "View all open decisions" }),
    ).toHaveAttribute("href", "/projects/PLAT/decisions");
  });

  it("shows the newest five of a longer list", async () => {
    const items = await make(8);

    answer(items, "next");
    await openSettled();

    expect(within(panel()).getByRole("heading")).toHaveTextContent(
      "Open decisions 8+",
    );
    expect(shown()).toStrictEqual(hrefs(items.slice(0, 5)));
  });

  it("is left out when nothing is open", async () => {
    answer([]);
    await openSettled();

    expect(screen.getByRole("region", { name: "Trackers" })).toBeVisible();
    expect(screen.queryByRole("region", { name: heading })).toBeNull();
  });

  it("drops a decision answered elsewhere, without a placeholder", async () => {
    const items = await make(3);

    answer(items);

    const live = await openSettled();
    const region = panel();

    answer(items.slice(1));
    act(() => {
      live.decisionChanged(items[0]?.id);
    });

    await waitFor(() => {
      expect(shown()).toStrictEqual(hrefs(items.slice(1)));
    });
    expect(region).toBeInTheDocument();
  });

  it("keeps the last list through a failed refresh and retries on its own", async () => {
    const user = userEvent.setup();
    const items = await make(3);

    answer(items);

    const live = await openSettled();

    failReads();
    act(() => {
      live.decisionChanged();
    });

    const retry = await within(panel()).findByRole("button", {
      name: "Retry decisions",
    });

    expect(shown()).toStrictEqual(hrefs(items));
    answer(items);
    await user.click(retry);
    await waitFor(() => {
      expect(retry).not.toBeInTheDocument();
    });
    expect(shown()).toStrictEqual(hrefs(items));
  });

  it("says when the decisions did not load, and shows them after a retry", async () => {
    const user = userEvent.setup();
    const items = await make(3);

    failReads();
    await openSettled();

    expect(panel()).toHaveTextContent("The decisions did not load.");
    answer(items);
    await user.click(
      within(panel()).getByRole("button", { name: "Retry decisions" }),
    );
    await waitFor(() => {
      expect(shown()).toStrictEqual(hrefs(items));
    });
  });

  it("keeps its place while a retry loads and when it finds none", async () => {
    const user = userEvent.setup();
    const held = Promise.withResolvers<void>();

    onTestFinished(() => {
      held.resolve();
    });

    failReads();
    await openSettled();

    const region = panel();

    server.use(
      http.get(endpoint, async () => {
        await held.promise;

        return HttpResponse.json({ items: [], nextCursor: null });
      }),
    );
    await user.click(
      within(region).getByRole("button", { name: "Retry decisions" }),
    );
    await expect(
      within(region).findByText("Loading decisions"),
    ).resolves.toBeInTheDocument();
    held.resolve();
    await expect(
      within(region).findByText("No open decisions."),
    ).resolves.toBeVisible();
    expect(within(region).getByRole("heading")).toHaveFocus();
  });
});
