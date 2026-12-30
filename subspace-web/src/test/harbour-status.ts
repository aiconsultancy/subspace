/** What the API answers about Harbour, the ship with a long status history. */
import { HttpResponse, http } from "msw";

import { exampleFleet, ships } from "@/mocks/fixtures/fleets.ts";

import { call } from "./mock-requests.ts";
import { server } from "./msw-server.ts";

import type {
  ChannelBriefing,
  ChannelStatus,
} from "@/integrations/channels/types.ts";

const fleetPath = `/api/v1/fleets/${exampleFleet.id}`;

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

/** The fleet's statuses, with these fields of Harbour's changed. */
async function changeStatus(fields: Partial<ChannelStatus>) {
  const { body } = await call<{ items: ChannelStatus[] }>(
    `${fleetPath}/channel-statuses`,
  );

  const items = body.items.map((status) =>
    status.shipId === ships.harbour ? { ...status, ...fields } : status,
  );

  server.use(
    http.get(`*${fleetPath}/channel-statuses`, () =>
      HttpResponse.json({ items }),
    ),
  );
}

/** Harbour's status no longer counts, for example when its captain changes. */
export async function withdrawStatus() {
  await changeStatus({
    current: null,
    freshness: "unverified",
    confirmed: false,
    actions: [],
  });
}

/** Simulate a response from an API that predates the channel check time. */
export async function omitCheckTime() {
  const { body } = await call<{ items: ChannelStatus[] }>(
    `${fleetPath}/channel-statuses`,
  );

  for (const item of body.items) delete item.checkedAt;
  server.use(
    http.get(`*${fleetPath}/channel-statuses`, () => HttpResponse.json(body)),
  );
}

/** The last check has expired, but the API still returns the briefing. */
export async function expireStatus() {
  await changeStatus({
    enabled: false,
    confirmed: false,
    freshness: "unverified",
  });
}

/** Harbour's captain has never posted a status. */
export async function forgetStatus() {
  await changeStatus({
    enabled: false,
    confirmed: false,
    freshness: "empty",
    current: null,
  });
}

/**
 * Harbour's captain posts a status. Reads of its history then wait until
 * `ready` settles.
 */
export async function postStatus(ready?: Promise<void>) {
  const page = await harbourHistory();

  if (page.current === null) throw new Error("Harbour has no status.");

  const current = { ...page.current, revision: page.current.revision + 1 };
  // The page holds as many as before, so its last one moves to the next page.
  const history = [page.current, ...page.history.slice(0, -1)];

  await changeStatus({ current });
  server.use(
    http.get(`*${fleetPath}/channel-status`, async ({ request }) => {
      await ready;

      // The older pages stay as the mock API has them.
      return asksOlder(request)
        ? undefined
        : HttpResponse.json({
            ...page,
            current,
            history,
            nextBefore: history.at(-1)?.revision,
          });
    }),
  );
}

/** A new request between two publications of the briefing. */
export async function receiveRequest() {
  await changeStatus({
    checkedAt: "2026-12-02T09:30:00Z",
    actions: [
      {
        id: "request:limit",
        shipId: ships.harbour,
        kind: "question",
        reference: "PLAT-14",
        title: "Keep the new comment limit?",
        urgent: false,
        createdAt: "2026-12-02T09:29:00Z",
      },
    ],
  });
}

export async function generateStatus() {
  const { current } = await harbourHistory();

  if (current === null) throw new Error("Harbour has no status.");

  await changeStatus({
    current: { ...current, generated: true },
    confirmed: false,
  });
}
