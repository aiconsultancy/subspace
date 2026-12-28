/** Steps the tests of fleet access in a person's panel share. */
import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";

import { get, json } from "./mock-requests.ts";
import { server } from "./msw-server.ts";
import { renderApp } from "./render.tsx";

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

/** The access panel of a person on People. */
export async function openPersonAccess(name: string) {
  const user = userEvent.setup();
  const app = await renderApp("/admin/people");

  await user.click(
    await screen.findByRole("button", { name: `Change access for ${name}` }),
  );

  const drawer = within(
    await screen.findByRole("dialog", { name: new RegExp(name, "u") }),
  );

  return { ...app, user, drawer };
}

/** The panel, with the person's role on the Example fleet read. */
export async function openFleetRole(name: string) {
  const opened = await openPersonAccess(name);
  const fleet = { name: "Example fleet" };
  const role = await opened.drawer.findByRole("combobox", fleet);

  return {
    ...opened,
    role,
    row: within(opened.drawer.getByRole("group", fleet)),
  };
}
