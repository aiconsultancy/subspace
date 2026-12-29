import { act, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import {
  askToMerge,
  askUrgently,
  holdReads,
  mergeRow,
  refuse,
  settled,
  statusesPath,
  urgentRow,
} from "@/test/fleet-requests.ts";
import { countRequests, renderLive } from "@/test/live-transport.ts";
import { server } from "@/test/msw-server.ts";
import { renderApp } from "@/test/render.tsx";
import { told } from "@/test/told.ts";

import type { QueryClient } from "@tanstack/react-query";

const rolesPath = "*/api/v1/me/fleets";

/** Reads `queryKey` again, and leaves the answer out. */
async function readAgain(
  client: QueryClient,
  queryKey: string[],
  path: string,
) {
  const { started } = holdReads(path);

  await act(async () => {
    void client.refetchQueries({ queryKey });
    await started;
    await told();
  });
}

function expectNoTrouble() {
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByText("Loading what needs you")).toBeNull();
}

describe("who sees fleet requests in Needs you", { timeout: 30_000 }, () => {
  beforeEach(() => {
    askToMerge();
    askUrgently();
  });

  it("leaves them out where the API has no fleet roles, also while the menu asks again", async () => {
    refuse(rolesPath, 404);
    const { services } = await renderApp("/");

    await screen.findByRole("link", { name: /^Decision ·/u });
    await screen.findAllByRole("link", { name: /^Awaiting access/u });
    expect(screen.queryByRole("link", { name: /^Fleet request/u })).toBeNull();
    expectNoTrouble();

    await readAgain(services.queryClient, ["fleets", "mine"], rolesPath);
    expectNoTrouble();
  });

  it("leaves out a fleet that refuses its statuses, also while they are read again", async () => {
    const path = statusesPath(trainingFleet.id);

    refuse(path, 404);
    const { services } = await renderApp("/");

    await screen.findByRole("link", { name: mergeRow });
    await waitFor(expectNoTrouble);

    await readAgain(
      services.queryClient,
      ["channels", "statuses", trainingFleet.id],
      path,
    );
    expectNoTrouble();
  });

  it("does not speak of fleet requests when every fleet refuses its statuses", async () => {
    refuse(statusesPath(exampleFleet.id), 403);
    refuse(statusesPath(trainingFleet.id), 404);
    server.use(
      http.get("*/api/v1/decisions", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
      http.get("*/api/v1/notifications", () =>
        HttpResponse.json({ items: [], nextCursor: null }),
      ),
    );
    await renderApp("/", { persona: "contributor" });

    await expect(
      screen.findByText("New decisions and mentions appear here."),
    ).resolves.toBeVisible();
    expectNoTrouble();
  });

  it("takes them away when the person loses their role in a fleet", async () => {
    const page = await renderLive("/");

    await screen.findByRole("link", { name: urgentRow });
    await settled(page);

    refuse(statusesPath(trainingFleet.id), 404);
    server.use(
      http.get(rolesPath, () =>
        HttpResponse.json({
          items: [{ id: exampleFleet.id, role: "commander" }],
        }),
      ),
    );
    act(() => {
      page.live.accessChanged();
    });

    await waitFor(() => {
      expect(screen.queryByRole("link", { name: urgentRow })).toBeNull();
    });
    await expect(
      screen.findByRole("link", { name: mergeRow }),
    ).resolves.toBeVisible();
    await waitFor(expectNoTrouble);
  });

  async function directoryReads(persona: "admin" | "viewer") {
    const names = countRequests(server.events, "/api/v1/fleets");
    const roles = countRequests(server.events, "/api/v1/me/fleets");

    await renderApp("/", { persona });
    await screen.findAllByRole("link", { name: /^Mention ·/u });
    await waitFor(expectNoTrouble);

    expect(roles()).toBe(1);

    return names;
  }

  it("skips the fleet directory when the person has no fleet role", async () => {
    server.use(http.get(rolesPath, () => HttpResponse.json({ items: [] })));
    const reads = await directoryReads("viewer");

    expect(reads()).toBe(0);
  });

  it("shows observers the crew menu without operator requests", async () => {
    const reads = await directoryReads("viewer");

    await screen.findByRole("link", { name: /^Channels/u });
    expect(reads()).toBe(1);
    expect(screen.queryByRole("link", { name: /^Fleet request/u })).toBeNull();
  });

  it("reads the fleet directory once for operators", async () => {
    const reads = await directoryReads("admin");

    await screen.findByRole("link", { name: mergeRow });
    expect(reads()).toBe(1);
  });
});
