import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { DecisionPage } from "@/integrations/decisions/types.ts";

const endpoint = "*/api/v1/decisions";
const heading = /^Open decisions/u;

const panel = () => screen.getByRole("region", { name: heading });

const identifiers = (region: HTMLElement) =>
  within(region)
    .getAllByRole("link", { name: /^D-/u })
    .map((link) => link.getAttribute("href"));

async function proposed() {
  const { body } = await call<DecisionPage>(
    "/decisions?project=PLAT&status=proposed",
  );

  return body;
}

/** Every read of the decisions fails until `server.resetHandlers()`. */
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
  await waitFor(
    () => {
      expect(reopened).toBe(true);
      expect(live.watched()).toContain("PLAT");
      expect(services.queryClient.isFetching()).toBe(0);
    },
    { timeout: 10_000 },
  );

  return live;
}

describe("a project's open decisions", { timeout: 15_000 }, () => {
  it("lists what is still proposed in the project, with a link to all of it", async () => {
    await openSettled();

    const region = panel();

    expect(within(region).getByRole("heading")).toHaveTextContent(
      "Open decisions 4",
    );
    expect(identifiers(region)).toStrictEqual([
      "/decisions/D-00042-PLAT",
      "/decisions/D-00041-PLAT",
      "/decisions/D-00040-PLAT",
      "/decisions/D-00039-PLAT",
    ]);
    expect(
      within(region).getByRole("link", { name: "View all open decisions" }),
    ).toHaveAttribute("href", "/decisions?project=PLAT");
  });

  it("shows the newest five of a longer list", async () => {
    const { items } = await proposed();

    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({
          items: [...items, ...items].map((item, index) => ({
            ...item,
            id: `${item.id}-${String(index)}`,
          })),
          nextCursor: "next",
        }),
      ),
    );
    await openSettled();

    const region = panel();

    expect(within(region).getByRole("heading")).toHaveTextContent(
      "Open decisions 8+",
    );
    expect(identifiers(region)).toHaveLength(5);
  });

  it("is left out when nothing is open", async () => {
    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await openSettled();

    expect(screen.getByRole("region", { name: "Trackers" })).toBeVisible();
    expect(screen.queryByRole("region", { name: heading })).toBeNull();
  });

  it("drops a decision answered elsewhere, without a placeholder", async () => {
    const { items } = await proposed();
    const live = await openSettled();
    const region = panel();

    server.use(
      http.get(endpoint, () =>
        HttpResponse.json({ items: items.slice(1), nextCursor: null }),
      ),
    );
    act(() => {
      live.decisionChanged(items[0]?.id);
    });

    await waitFor(() => {
      expect(identifiers(region)).toHaveLength(items.length - 1);
    });
    expect(region).toBeInTheDocument();
  });

  it("keeps the last list through a failed refresh and retries on its own", async () => {
    const user = userEvent.setup();
    const live = await openSettled();
    const region = panel();

    failReads();
    act(() => {
      live.decisionChanged();
    });

    const retry = await within(region).findByRole("button", {
      name: "Retry decisions",
    });

    expect(identifiers(region)).toHaveLength(4);
    server.resetHandlers();
    await user.click(retry);
    await waitFor(() => {
      expect(retry).not.toBeInTheDocument();
    });
    expect(identifiers(region)).toHaveLength(4);
  });

  it("says when the decisions did not load, and shows them after a retry", async () => {
    const user = userEvent.setup();

    failReads();
    await openSettled();

    const region = panel();

    expect(region).toHaveTextContent("The decisions did not load.");
    server.resetHandlers();
    await user.click(
      within(region).getByRole("button", { name: "Retry decisions" }),
    );
    await waitFor(() => {
      expect(identifiers(region)).toHaveLength(4);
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
