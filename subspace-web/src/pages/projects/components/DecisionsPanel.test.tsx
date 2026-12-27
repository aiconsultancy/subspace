import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";

import { failNext } from "@/mocks/state.ts";
import { renderLive } from "@/test/live-transport.ts";
import { call } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";

import type { DecisionPage } from "@/integrations/decisions/types.ts";

const endpoint = "*/api/v1/decisions";
const heading = /^Open decisions/u;

const panel = async () => screen.findByRole("region", { name: heading });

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

function failReads() {
  for (let attempt = 0; attempt < 3; attempt += 1)
    failNext({ method: "GET", path: "/decisions", status: 503 });
}

describe("a project's open decisions", () => {
  it("lists what is still proposed in the project, with a link to all of it", async () => {
    await renderLive("/projects/PLAT");

    const region = await panel();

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
    await renderLive("/projects/PLAT");

    const region = await panel();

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
    const { services } = await renderLive("/projects/PLAT");

    await screen.findByRole("region", { name: "Trackers" });
    await waitFor(() => {
      expect(services.queryClient.isFetching()).toBe(0);
    });
    expect(screen.queryByRole("region", { name: heading })).toBeNull();
  });

  it("drops a decision answered elsewhere, without a placeholder", async () => {
    const { items } = await proposed();
    const { live } = await renderLive("/projects/PLAT");
    const region = await panel();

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
    const { live } = await renderLive("/projects/PLAT");
    const region = await panel();

    failReads();
    act(() => {
      live.decisionChanged();
    });

    const retry = await within(region).findByRole("button", {
      name: "Retry decisions",
    });

    expect(identifiers(region)).toHaveLength(4);
    await user.click(retry);
    await waitFor(() => {
      expect(retry).not.toBeInTheDocument();
    });
    expect(identifiers(region)).toHaveLength(4);
  });

  it("says when the decisions did not load, and tries again", async () => {
    const user = userEvent.setup();

    failReads();
    await renderLive("/projects/PLAT");

    const region = await panel();

    expect(region).toHaveTextContent("The decisions did not load.");
    await user.click(
      within(region).getByRole("button", { name: "Retry decisions" }),
    );
    await waitFor(() => {
      expect(identifiers(region)).toHaveLength(4);
    });
  });
});
