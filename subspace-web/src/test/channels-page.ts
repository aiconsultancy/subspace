/** Opening and reading the Channels pages in tests. */
import { notifyManager } from "@tanstack/react-query";
import { act, screen, within } from "@testing-library/react";

import { http } from "msw";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { problem } from "@/mocks/http.ts";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";

import { setListHeight } from "./list-size.ts";
import { server } from "./msw-server.ts";
import { renderApp } from "./render.tsx";

import type { Services } from "@/app/services.ts";

/** The address of a channel of the example fleet. */
export function channelPath(channel: string) {
  return `/channels/${exampleFleet.id}/${channel}`;
}

/** Opens an address on a screen, and waits for the signed-in layout. */
export async function openChannels(address: string) {
  setListHeight(600);

  const result = await renderApp(address);
  await screen.findByRole("main");

  return result;
}

export function main() {
  return within(screen.getByRole("main"));
}

/** Waits for the large line of a status or a state in its place. */
export async function findHeadline(name: string) {
  return main().findByRole("heading", { level: 3, name });
}

/** Makes every read of a fleet's statuses, or of one status, fail until the handlers are reset. */
export function failReads(endpoint: "channel-status" | "channel-statuses") {
  server.use(
    http.get(`*/api/v1/fleets/:fleetId/${endpoint}`, () =>
      problem(503, "Try again later."),
    ),
  );
}

/** Reads every fleet's statuses again, as the page does on its own, and shows them. */
export async function refreshStatuses({ queryClient }: Services) {
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: channelKeys.allStatuses });
    // The page hears of the answers in the query library's next batch.
    const { promise, resolve } = Promise.withResolvers<void>();

    notifyManager.schedule(resolve);
    await promise;
  });
}
