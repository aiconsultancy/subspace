import { HttpResponse, http } from "msw";

import {
  beaconCheckouts,
  portalCommitted,
  portalPatchTail,
  portalWorking,
  trackerCommitted,
} from "@/mocks/fixtures/crew-checkouts.ts";
import { exampleFleet } from "@/mocks/fixtures/fleets.ts";
import { mockRoute, problem } from "@/mocks/http.ts";

import { fleetRole } from "./fleets.ts";

import type { CrewDiff } from "@/integrations/fleets/types.ts";

// Stargate registrations follow the fleet's ship channels, independently of IRC nicks.
const ship = "beacon";
const registrations = new Set(["anvil", ship, "compass", "harbour"]);
const root = "*/api/v1/fleets/:fleetId/ships/:captain";
const diffRoute = `${root}/crew/:member/diff`;

function checkShip(fleetId: unknown, captain: unknown) {
  if (
    typeof fleetId !== "string" ||
    fleetRole(fleetId) === null ||
    fleetId !== exampleFleet.id
  )
    return problem(403, "This account cannot access the fleet service.");

  if (typeof captain !== "string" || !registrations.has(captain))
    return problem(404, "Crew changes are unavailable for this checkout.");

  return null;
}

const changed = () =>
  problem(409, "This checkout has changed. Refresh the diff.");

function readDiff(
  {
    params,
    request,
  }: {
    readonly params: {
      readonly fleetId?: unknown;
      readonly captain?: unknown;
      readonly member?: unknown;
    };
    readonly request: Request;
  },
  patch: boolean,
) {
  const denied = checkShip(params.fleetId, params.captain);

  if (denied) return denied;

  const query = new URL(request.url).searchParams;
  const mode = query.get("mode");
  const project = query.get("project");
  const page = query.get("page");

  const checkout =
    params.captain === ship
      ? beaconCheckouts.find(
          (item) => item.project === project && item.member === params.member,
        )
      : undefined;

  if (mode !== "branch" && mode !== "committed" && mode !== "working")
    return problem(400, "Unknown comparison mode.");

  if (!checkout)
    return problem(404, "Crew changes are unavailable for this checkout.");

  const committed = project === "portal" ? portalCommitted : trackerCommitted;
  const working = project === "portal" ? portalWorking : [];

  const files = {
    branch: [...working, ...committed].toSorted((a, b) =>
      a.path.localeCompare(b.path),
    ),
    committed,
    working,
  }[mode];

  const fingerprint = `${checkout.head}-${mode}`;

  if (patch) {
    const path = query.get("path");

    const file = files.find(
      (item) => item.path === path && item.patchNextPage !== undefined,
    );

    if (
      page === null ||
      page !== file?.patchNextPage ||
      query.get("at") !== fingerprint
    )
      return changed();

    const { patchNextPage: _cursor, ...metadata } = file;

    return HttpResponse.json({
      fingerprint,
      file: { ...metadata, patch: portalPatchTail },
    });
  }

  if (page !== null && (page !== fingerprint || files.length <= 4))
    return changed();

  const result: CrewDiff = {
    ship,
    member: checkout.member,
    project,
    mode,
    branch: checkout.branch,
    head: checkout.head,
    base: { ref: "origin/main", commit: "383b416" },
    fingerprint,
    unstable: false,
    total: files.length,
    additions: files.reduce((total, file) => total + (file.additions ?? 0), 0),
    deletions: files.reduce((total, file) => total + (file.deletions ?? 0), 0),
    files: page === null ? files.slice(0, 4) : files.slice(4),
  };

  if (page === null && files.length > 4) result.nextPage = fingerprint;

  return HttpResponse.json(result);
}

export const handlers = [
  http.get(
    `${root}/checkouts`,
    mockRoute(
      ({ params }) =>
        checkShip(params["fleetId"], params["captain"]) ??
        HttpResponse.json({
          items: params["captain"] === ship ? beaconCheckouts : [],
          partial: false,
        }),
    ),
  ),
  http.get(
    diffRoute,
    mockRoute((info) => readDiff(info, false)),
  ),
  http.get(
    `${diffRoute}/file`,
    mockRoute((info) => readDiff(info, true)),
  ),
];
