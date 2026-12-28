/** What two fleets of the admin persona ask of them, for tests. */
import { HttpResponse, http } from "msw";

import { exampleFleet, ships, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { requestOf, statusOf } from "@/test/channels.ts";
import { server } from "@/test/msw-server.ts";

import type { ChannelRequest } from "@/integrations/channels/types.ts";

export const mergeRow =
  /^Fleet request · Merge requested · marsh\/tracker#7 Ship/u;

export const urgentRow = /^Fleet request · Urgent · MOB-13 Approve/u;

const merge = requestOf({
  id: "merge",
  kind: "merge",
  reference: "marsh/tracker#7",
  title: "Ship the retry limits",
  createdAt: "2026-12-02T09:00:00Z",
});

const urgent = requestOf({
  id: "urgent",
  shipId: ships.skiff,
  kind: "approval",
  reference: "MOB-13",
  title: "Approve a larger store",
  urgent: true,
  createdAt: "2026-11-01T09:00:00Z",
});

export function statusesPath(fleetId: string) {
  return `*/api/v1/fleets/${fleetId}/channel-statuses`;
}

/** The fleet's one channel, a ship or Starbase, asks these. */
export function asks(
  fleetId: string,
  shipId: string | null,
  actions: ChannelRequest[],
) {
  server.use(
    http.get(statusesPath(fleetId), () =>
      HttpResponse.json({ items: [statusOf({ shipId, actions })] }),
    ),
  );
}

export function askToMerge() {
  asks(exampleFleet.id, null, [merge]);
}

export function askUrgently() {
  asks(trainingFleet.id, ships.skiff, [urgent]);
}

/** Every read of `path` ends with this status, and no answer. */
export function refuse(path: string, status: number) {
  server.use(http.get(path, () => new HttpResponse(null, { status })));
}

/** Reads of `path` wait until this is called, then get their usual answer. */
export function holdReads(path: string) {
  const { promise, resolve } = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();

  server.use(
    http.get(path, async () => {
      started.resolve(undefined);
      await promise;

      return undefined;
    }),
  );

  return {
    started: started.promise,
    release: () => {
      resolve(undefined);
    },
  };
}
