import { HttpResponse, http } from "msw";

import { isRecord } from "@/lib/is-record.ts";
import { exampleFleet, fleets } from "@/mocks/fixtures/fleets.ts";
import { everyone } from "@/mocks/fixtures/people.ts";

import { mockRoute, pageResponse, problem } from "@/mocks/http.ts";
import { signedInPerson } from "@/mocks/scope.ts";
import { emitLive, mockState, onMockReset } from "@/mocks/state.ts";

import type {
  FleetAccess,
  FleetAccessUpdate,
  FleetGrant,
} from "@/integrations/fleets/types.ts";

type Fleet = (typeof fleets)[number];

const people = everyone
  .filter((person) => person.kind === "human")
  .map(({ id, displayName }) => ({ id, name: displayName }));

const stores = new Map<
  string,
  { version: number; grants: readonly FleetGrant[] }
>();

function increasesAccess(
  current: FleetGrant | undefined,
  next: FleetAccessUpdate,
) {
  const order = { observer: 1, admiral: 2, fleetAdmin: 3 };

  return (
    (next.role !== null &&
      order[next.role] > (current === undefined ? 0 : order[current.role])) ||
    (next.officerCode === true && !current?.officerCode) ||
    (next.pairing && !current?.pairing) ||
    (next.providers && !current?.providers)
  );
}

function reset() {
  for (const fleet of fleets)
    stores.set(fleet.id, {
      version: fleet.grants.length === 0 ? 0 : 1,
      grants: fleet.grants,
    });
}

reset();

onMockReset(reset);

function accessFor(
  fleet: Fleet,
  state: { version: number; grants: readonly FleetGrant[] },
): FleetAccess {
  const member = signedInPerson();
  const grant = state.grants.find(({ subject }) => subject === member.id);
  const inherited = state.grants.find(({ subject }) => subject === "all");

  const role = grant?.role ?? inherited?.role ?? null;
  const canManage = role === "fleetAdmin" || member.isAdmin;

  return {
    version: state.version,
    role,
    officerCode: grant?.officerCode ?? false,
    pairing: grant?.pairing ?? false,
    providers: grant?.providers ?? false,
    canManage,
    services: fleet.services,
    grants: canManage ? [...state.grants] : [],
    people: canManage ? people : [],
  };
}

/**
 * The person's effective role, as the API's status reads check it: an
 * organisation administrator acts as a fleet administrator everywhere.
 */
export function fleetRole(fleetId: string) {
  if (signedInPerson().isAdmin) return "fleetAdmin";

  const record = readsFleet(fleetId);

  return record === undefined
    ? null
    : accessFor(record.fleet, record.state).role;
}

function readsFleet(id: unknown) {
  const fleet = fleets.find(({ id: fleetId }) => id === fleetId);
  const state = fleet === undefined ? undefined : stores.get(fleet.id);

  return fleet === undefined || state === undefined
    ? undefined
    : { fleet, state };
}

function validUpdate(value: unknown): value is FleetAccessUpdate {
  return (
    isRecord(value) &&
    typeof value["version"] === "number" &&
    Number.isInteger(value["version"]) &&
    (value["role"] === null ||
      value["role"] === "observer" ||
      value["role"] === "admiral" ||
      value["role"] === "fleetAdmin") &&
    (value["officerCode"] === undefined ||
      typeof value["officerCode"] === "boolean") &&
    typeof value["pairing"] === "boolean" &&
    typeof value["providers"] === "boolean"
  );
}

const repository = "example/project";

const entry = {
  id: "00000000-0000-4000-8000-000000000041",
  kind: "repository.checkout",
  outcome: "failed",
  subject: repository,
  summary: "GitHub denied read access.",
  actorName: "Example officer",
  actorId: "00000000-0000-4000-8000-000000000042",
  occurredAt: "2026-01-02T03:04:05.000Z",
};

export const handlers = [
  http.get(
    "*/api/v1/me/fleets",
    mockRoute(() =>
      HttpResponse.json({
        items: fleets.flatMap(({ id, name }) => {
          const role = fleetRole(id);

          return role === null
            ? []
            : [{ id, name, role, canMessage: role !== "observer" }];
        }),
      }),
    ),
  ),
  http.get(
    "*/api/v1/fleets",
    mockRoute(({ request }) =>
      pageResponse(
        fleets.map(
          ({ services: _services, grants: _grants, ...fleet }) => fleet,
        ),
        new URL(request.url),
      ),
    ),
  ),
  http.get(
    "*/api/v1/fleets/:fleetId/access",
    mockRoute(({ params }) => {
      const record = readsFleet(params["fleetId"]);

      return record === undefined
        ? problem(404, "Fleet not found.")
        : HttpResponse.json(accessFor(record.fleet, record.state));
    }),
  ),
  http.put(
    "*/api/v1/fleets/:fleetId/access/:subject",
    mockRoute(async ({ params, request }) => {
      const body: unknown = await request.json();
      const record = readsFleet(params["fleetId"]);

      if (record === undefined) return problem(404, "Fleet not found.");

      const { fleet, state } = record;

      const access = accessFor(fleet, state);

      if (!access.canManage)
        return problem(
          403,
          "Fleet access management requires a fleet or organisation administrator.",
        );

      const subject = String(params["subject"]);

      if (!validUpdate(body)) return problem(400, "Invalid fleet grant.");

      if (body.version !== state.version)
        return problem(409, "Fleet access changed.", {
          currentVersion: state.version,
        });
      const previous = state.grants.find((grant) => grant.subject === subject);
      const { role, pairing, providers } = body;

      const officerCode =
        body.officerCode ??
        ((role === "admiral" || role === "fleetAdmin") &&
          previous?.officerCode === true);

      if (
        (subject === "all" && role !== null && role !== "observer") ||
        ((role === null || role === "observer") &&
          (officerCode || pairing || providers))
      )
        return problem(
          400,
          "Only admirals and fleet administrators can receive additional permissions. All members can receive observer access.",
        );

      const self = signedInPerson();
      const current = state.grants.find((grant) => grant.subject === self.id);

      if (
        (subject === "all" && role !== null && access.role === null) ||
        (subject === self.id &&
          increasesAccess(current, { ...body, officerCode }))
      )
        return problem(403, "You cannot increase your own fleet access.");

      if (
        subject !== "all" &&
        role !== null &&
        !people.some(({ id }) => id === subject)
      )
        return problem(
          404,
          "An active person in this organisation was not found.",
        );

      if (
        (previous?.role ?? null) === role &&
        (previous?.officerCode ?? false) === officerCode &&
        (previous?.pairing ?? false) === pairing &&
        (previous?.providers ?? false) === providers
      )
        return HttpResponse.json(access);

      const grants = state.grants.filter((grant) => grant.subject !== subject);

      if (role !== null)
        grants.push({ subject, role, officerCode, pairing, providers });
      const updated = { version: state.version + 1, grants };
      stores.set(fleet.id, updated);
      emitLive({ event: "accessChanged", data: {} });

      return HttpResponse.json(accessFor(fleet, updated));
    }),
  ),
  http.get(
    "*/api/v1/fleets/:fleetId/activity",
    mockRoute(({ params, request }) => {
      if (mockState().persona !== "admin")
        return problem(
          403,
          "Fleet activity is available to its agents and organisation administrators.",
        );

      if (readsFleet(params["fleetId"]) === undefined)
        return problem(404, "Fleet not found.");
      const url = new URL(request.url);

      const matches = ["kind", "outcome", "subject"].every((field) => {
        const filter = url.searchParams.get(field);

        return (
          filter === null ||
          (field === "kind" && filter === entry.kind) ||
          (field === "outcome" && filter === entry.outcome) ||
          (field === "subject" && filter === entry.subject)
        );
      });

      return pageResponse(
        matches && params["fleetId"] === exampleFleet.id ? [entry] : [],
        url,
      );
    }),
  ),
];
