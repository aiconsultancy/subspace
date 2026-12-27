/** Opening and reading the Channels pages in tests. */
import { act, screen, within } from "@testing-library/react";

import { HttpResponse, http } from "msw";

import { channelKeys } from "@/integrations/channels/keys.ts";
import { problem } from "@/mocks/http.ts";
import { exampleFleet, ships } from "@/mocks/fixtures/fleets.ts";

import { call } from "./mock-requests.ts";
import { server } from "./msw-server.ts";
import { renderApp } from "./render.tsx";

import type { Services } from "@/app/services.ts";
import type {
  ChannelBriefing,
  ChannelStatus,
} from "@/integrations/channels/types.ts";

const fleetPath = `/api/v1/fleets/${exampleFleet.id}`;

/** The address of a channel of the example fleet. */
export function channelPath(channel: string) {
  return `/channels/${exampleFleet.id}/${channel}`;
}

/** Opens an address and waits for the signed-in layout. */
export async function openChannels(address: string) {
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

/** Reads every fleet's statuses again, as the page does on its own. */
export async function refreshStatuses({ queryClient }: Services) {
  await act(async () => {
    await queryClient.refetchQueries({ queryKey: channelKeys.allStatuses });
  });
}

/** Whether a read of a channel's history asks for a page after the first. */
function asksOlder(request: Request) {
  return new URL(request.url).searchParams.has("before");
}

/** Reads of older revisions wait until `ready` settles. */
export function holdOlderRevisions(ready: Promise<void>) {
  server.use(
    http.get(`*${fleetPath}/channel-status`, async ({ request }) => {
      if (asksOlder(request)) await ready;
    }),
  );
}

/** The first page of Harbour's history, as the mock API has it. */
async function harbourHistory() {
  const { body } = await call<ChannelStatus & { history: ChannelBriefing[] }>(
    `${fleetPath}/channel-status?shipId=${ships.harbour}`,
  );

  return body;
}

/**
 * The API leaves out every revision on the first page of Harbour's history,
 * and still names an older page.
 */
export async function withholdRecentRevisions() {
  const page = await harbourHistory();

  server.use(
    http.get(`*${fleetPath}/channel-status`, ({ request }) =>
      asksOlder(request)
        ? undefined
        : HttpResponse.json({ ...page, history: [] }),
    ),
  );
}

/**
 * Harbour's captain posts a status. Reads of its history then wait until
 * `ready` settles.
 */
export async function postStatus(ready: Promise<void>) {
  const { body: statuses } = await call<{ items: ChannelStatus[] }>(
    `${fleetPath}/channel-statuses`,
  );

  const page = await harbourHistory();

  if (page.current === null) throw new Error("Harbour has no status.");

  const current = { ...page.current, revision: page.current.revision + 1 };

  server.use(
    http.get(`*${fleetPath}/channel-statuses`, () =>
      HttpResponse.json({
        items: statuses.items.map((status) =>
          status.shipId === ships.harbour ? { ...status, current } : status,
        ),
      }),
    ),
    http.get(`*${fleetPath}/channel-status`, async ({ request }) => {
      await ready;

      // The older pages stay as the mock API has them.
      return asksOlder(request)
        ? undefined
        : HttpResponse.json({
            ...page,
            current,
            history: [page.current, ...page.history],
          });
    }),
  );
}
