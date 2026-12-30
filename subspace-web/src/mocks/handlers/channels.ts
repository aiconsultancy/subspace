/**
 * Channel statuses, for anyone with a role on the fleet. A ship reports its
 * own requests; Starbase reports its own and every ship's. Each person is
 * shown only what is asked of them.
 */
import { HttpResponse, http } from "msw";

import { fixtureChannels } from "@/mocks/fixtures/channels.ts";
import { inOrderMade, mockRoute, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";

import { fleetRole } from "./fleets.ts";

import type { ChannelStatus } from "@/integrations/channels/types.ts";
import type { FixtureChannel } from "@/mocks/fixtures/channels.ts";

const historyPage = 20;

function unavailable() {
  return problem(404, "Channel unavailable.");
}

/** The fleet's channels, Starbase first; none without a role on it. */
function readableChannels(fleetId: unknown) {
  const channels = fixtureChannels.filter(
    (channel) => channel.fleetId === fleetId,
  );

  return channels[0] !== undefined && fleetRole(channels[0].fleetId) !== null
    ? channels
    : [];
}

function toStatus(
  channel: FixtureChannel,
  fleet: readonly FixtureChannel[],
): ChannelStatus {
  const reader = signedInPerson().id;
  const covered = channel.shipId === null ? fleet : [channel];

  return {
    shipId: channel.shipId,
    enabled: channel.enabled,
    checkedAt:
      channel.briefings[0] === undefined
        ? null
        : new Date(
            Date.parse(channel.briefings[0].updatedAt) + 60_000,
          ).toISOString(),
    confirmed: covered.every(({ confirmed }) => confirmed),
    baseRevision: null,
    issueReferences: [],
    freshness: channel.freshness,
    current: channel.briefings[0] ?? null,
    actions: covered
      .flatMap(({ shipId, requests }) =>
        requests.map((request) => ({ ...request, shipId })),
      )
      .filter(({ assigneeId }) => assigneeId === reader)
      .toSorted(
        (left, right) =>
          Number(right.urgent) - Number(left.urgent) ||
          inOrderMade(left, right),
      ),
  };
}

export const handlers = [
  http.get(
    "*/api/v1/me/channel-request-counts",
    mockRoute(() => {
      const ids = new Set(fixtureChannels.map((c) => c.fleetId));

      const items = [...ids].flatMap((fleetId) => {
        const role = fleetRole(fleetId);

        if (role === null || role === "observer") return [];
        const channels = readableChannels(fleetId);

        const actions = channels.flatMap(
          (channel) => toStatus(channel, channels).actions,
        );

        return [
          { fleetId, count: new Set(actions.map((action) => action.id)).size },
        ];
      });

      return HttpResponse.json({ items });
    }),
  ),
  http.get(
    "*/api/v1/fleets/:fleetId/channel-statuses",
    mockRoute(({ params }) => {
      const fleet = readableChannels(params["fleetId"]);

      return fleet.length === 0
        ? unavailable()
        : HttpResponse.json({
            items: fleet.map((channel) => toStatus(channel, fleet)),
          });
    }),
  ),
  http.get(
    "*/api/v1/fleets/:fleetId/channel-status",
    mockRoute(({ params, request }) => {
      const query = new URL(request.url).searchParams;
      const fleet = readableChannels(params["fleetId"]);

      const channel = fleet.find(
        ({ shipId }) => shipId === query.get("shipId"),
      );

      if (channel === undefined) return unavailable();

      const before = Number(query.get("before") ?? Infinity);

      const earlier = channel.briefings
        .slice(1)
        .filter(({ revision }) => revision < before);

      const history = earlier.slice(0, historyPage);

      return HttpResponse.json({
        ...toStatus(channel, fleet),
        history,
        nextBefore:
          earlier.length > historyPage
            ? (history.at(-1)?.revision ?? null)
            : null,
      });
    }),
  ),
];
