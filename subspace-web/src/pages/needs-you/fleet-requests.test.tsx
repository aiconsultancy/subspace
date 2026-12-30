import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf, statusOf } from "@/test/channels.ts";
import { openChannels } from "@/test/channels-page.ts";
import {
  askToMerge,
  askUrgently,
  asks,
  mergeRow,
  refuse,
  statusesPath,
  urgentRow,
} from "@/test/fleet-requests.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";

function rows(list = "Needs you") {
  return within(screen.getByRole("list", { name: list })).getAllByRole("link");
}

/** Where these rows lead, in an order of its own. */
const targets = (links: HTMLElement[]) =>
  links.map((link) => link.getAttribute("href")).toSorted();

describe("fleet requests in Needs you", () => {
  beforeEach(() => {
    askToMerge();
    askUrgently();
  });

  it("puts what is urgent first and opens the channel that asks", async () => {
    await renderApp("/");

    const first = await screen.findByRole("link", { name: urgentRow });

    expect(rows()[0]).toBe(first);
    expect(first).toHaveAttribute(
      "href",
      `/channels/${trainingFleet.id}/${ships.skiff}`,
    );
    expect(screen.getByRole("link", { name: mergeRow })).toHaveAttribute(
      "href",
      `/channels/${exampleFleet.id}/starbase`,
    );
  });

  it("counts what the menu counts, and opens it where Comms does", async () => {
    const actions = [
      requestOf({ id: "on-both", shipId: ships.skiff }),
      requestOf({ id: "on-starbase", shipId: ships.skiff }),
    ];

    // The ship shows only the first of its two requests; Starbase shows both.
    server.use(
      http.get(statusesPath(trainingFleet.id), () =>
        HttpResponse.json({
          items: [
            statusOf({ actions }),
            statusOf({ shipId: ships.skiff, actions: actions.slice(0, 1) }),
          ],
        }),
      ),
    );

    const asking = [
      `/channels/${exampleFleet.id}/starbase`,
      `/channels/${trainingFleet.id}/starbase`,
      `/channels/${trainingFleet.id}/${ships.skiff}`,
    ].toSorted();

    const { router } = await openChannels("/");

    await waitFor(() => {
      expect(
        targets(screen.getAllByRole("link", { name: /^Fleet request/u })),
      ).toStrictEqual(asking);
    });
    await expect(
      screen.findByRole("link", { name: /^Channels\s*3\s*requests$/u }),
    ).resolves.toBeVisible();

    await act(async () => router.navigate({ to: "/channels/comms" }));
    await screen.findByRole("heading", { level: 2, name: "Comms" });
    expect(targets(rows("Requests"))).toStrictEqual(asking);
  });

  it("links to a ship with an expired check from both Needs you and Comms", async () => {
    const ship = statusOf({
      shipId: ships.skiff,
      enabled: false,
      confirmed: false,
      freshness: "unverified",
      actions: [
        requestOf({ shipId: ships.skiff, title: "Keep the offline store?" }),
      ],
    });

    server.use(
      http.get(statusesPath(trainingFleet.id), () =>
        HttpResponse.json({ items: [ship] }),
      ),
    );

    const { router } = await openChannels("/");
    const name = /Keep the offline store/u;
    const target = `/channels/${trainingFleet.id}/${ships.skiff}`;

    await expect(screen.findByRole("link", { name })).resolves.toHaveAttribute(
      "href",
      target,
    );
    await act(async () => router.navigate({ to: "/channels/comms" }));
    await screen.findByRole("heading", { level: 2, name: "Comms" });
    await expect(screen.findByRole("link", { name })).resolves.toHaveAttribute(
      "href",
      target,
    );
  });

  it("shows five and links to the rest in Comms", async () => {
    asks(
      exampleFleet.id,
      null,
      Array.from({ length: 6 }, (_, index) =>
        requestOf({ id: `request-${index}` }),
      ),
    );
    asks(trainingFleet.id, ships.skiff, []);
    await renderApp("/");

    await expect(
      screen.findByRole("link", { name: "More fleet requests" }),
    ).resolves.toHaveAttribute("href", "/channels/comms");
    expect(
      screen.getAllByRole("link", { name: /^Fleet request/u }),
    ).toHaveLength(5);
  });

  it("keeps one fleet's requests when another's do not load, and tries again", async () => {
    const user = userEvent.setup();

    refuse(statusesPath(trainingFleet.id), 500);
    await renderApp("/");

    await expect(
      screen.findByText("Some fleet requests did not load."),
    ).resolves.toBeVisible();
    expect(screen.getByRole("link", { name: mergeRow })).toBeVisible();

    askUrgently();
    await user.click(screen.getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("link", { name: urgentRow }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
