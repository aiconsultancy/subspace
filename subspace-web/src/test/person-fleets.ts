/** Steps the tests of fleet access in a person's panel share. */
import { within } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";

import { exampleFleet } from "@/mocks/fixtures/fleets.ts";

import { get, json, send } from "./mock-requests.ts";
import { server } from "./msw-server.ts";
import { openPersonAccess } from "./person-access.ts";

import type { FleetAccess } from "@/integrations/fleets/types.ts";

/** Records every grant written, and lets the mock API answer. */
export function recordGrants() {
  const write = vi.fn<(subject: unknown, body: unknown) => void>();

  server.use(
    http.put(
      "*/api/v1/fleets/:fleetId/access/:subject",
      async ({ params, request }) => {
        write(params["subject"], await request.clone().json());
      },
    ),
  );

  return write;
}

/** Answers a fleet's access read with the mock's answer and these changes. */
export async function changeFleetAccess(
  fleetId: string,
  change: Partial<FleetAccess>,
) {
  const path = `/api/v1/fleets/${fleetId}/access`;
  const access = await json<FleetAccess>(await get(path));

  server.use(
    http.get(`*${path}`, () => HttpResponse.json({ ...access, ...change })),
  );
}

/** The Example fleet no longer lists anyone, nor takes a grant for them. */
export async function deactivateEveryone() {
  await changeFleetAccess(exampleFleet.id, { people: [] });
  missGrants("An active person in this organisation was not found.");
}

/** Answers every grant with a 404 in these words of the API. */
export function missGrants(detail: string) {
  server.use(
    http.put("*/api/v1/fleets/:fleetId/access/:subject", () =>
      HttpResponse.json({ detail }, { status: 404 }),
    ),
  );
}

/** Someone else sets a role on the Example fleet, which makes a new version. */
export async function changeGrant(userId: string, role: string, version = 1) {
  await send("PUT", `/fleets/${exampleFleet.id}/access/${userId}`, {
    version,
    role,
    officerCode: false,
    pairing: false,
    providers: false,
  });
}

/** Fails every read of `path` (after `/api/v1`) until `recover` runs. */
export function failReads(path: string, status = 503) {
  let failing = true;

  server.use(
    http.get(`*/api/v1${path}`, () =>
      failing ? HttpResponse.json({}, { status }) : undefined,
    ),
  );

  return {
    recover: () => {
      failing = false;
    },
  };
}

/** The panel, with the person's role on the Example fleet read. */
export async function openFleetRole(name: string) {
  const opened = await openPersonAccess(name);
  const fleet = { name: "Example fleet" };
  const role = await opened.drawer.findByRole("combobox", fleet);
  const row = within(opened.drawer.getByRole("group", fleet));

  return {
    ...opened,
    role,
    row,
    confirm: async () => {
      await opened.user.click(row.getByRole("button", { name: "Change" }));
    },
  };
}
