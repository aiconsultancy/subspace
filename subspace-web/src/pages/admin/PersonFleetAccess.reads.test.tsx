import { waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { exampleFleet, trainingFleet } from "@/mocks/fixtures/fleets.ts";
import { countRequests } from "@/test/live-transport.ts";
import { get, json } from "@/test/mock-requests.ts";
import { server } from "@/test/msw-server.ts";
import { openPersonAccess } from "@/test/person-access.ts";
import {
  changeFleetAccess,
  failReads,
  openFleetRole,
} from "@/test/person-fleets.ts";
import { renderApp } from "@/test/render.tsx";

const training = { name: "Training fleet" };
const example = { name: "Example fleet" };
const research = { name: "Research" };
const section = { name: "Fleet access" };
const again = { name: "Try again" };
const lastRead = /^Showing what was last read/u;
const fleetAccessKey = ["fleets", "directory", exampleFleet.id, "access"];
const trainingAccess = `/fleets/${trainingFleet.id}/access`;

describe("the fleets in a person's panel", () => {
  it("keeps the other roles working when one fleet does not load", async () => {
    const reads = failReads(trainingAccess);
    const opened = await openFleetRole("Rui Barros");
    const { user, drawer, role, row, confirm } = opened;
    await expect(drawer.findByRole("alert")).resolves.toHaveTextContent(
      "Subspace is briefly unavailable.",
    );
    expect(drawer.queryByRole("combobox", training)).toBeNull();
    expect(drawer.getByRole("combobox", research)).toBeEnabled();
    await user.selectOptions(role, "Observer");
    await confirm();
    await row.findByText("Saved as “Observer”.");
    reads.recover();
    await user.click(drawer.getByRole("button", again));
    await expect(
      drawer.findByRole("combobox", training),
    ).resolves.toBeEnabled();
    expect(drawer.queryByRole("alert")).toBeNull();
  });

  it("does not wait for a fleet that is slow to read", async () => {
    const { promise, resolve } = Promise.withResolvers<void>();

    onTestFinished(() => {
      resolve();
    });
    server.use(
      http.get(`*/api/v1${trainingAccess}`, async () => {
        await promise;
      }),
    );
    const opened = await openFleetRole("Rui Barros");
    const { user, drawer, role, row, confirm } = opened;
    expect(drawer.getByText("Loading fleet")).toBeInTheDocument();
    await user.selectOptions(role, "Observer");
    await confirm();
    await row.findByText("Saved as “Observer”.");
    resolve();
    await expect(
      drawer.findByRole("combobox", training),
    ).resolves.toBeEnabled();
  });

  it("keeps a fleet that could not be read again, with its controls off", async () => {
    const opened = await openFleetRole("Rui Barros");
    const { user, services, role, row } = opened;
    const refresh = { queryKey: fleetAccessKey };
    await user.selectOptions(role, "Observer");
    const reads = failReads(`/fleets/${exampleFleet.id}/access`);
    void services.queryClient.invalidateQueries(refresh);
    await row.findByText(lastRead);
    expect(role).toHaveValue("observer");
    expect(role).toBeDisabled();
    expect(row.getByRole("button", { name: "Change" })).toBeDisabled();
    expect(row.queryByRole("alert")).toBeNull();
    reads.recover();
    void services.queryClient.invalidateQueries(refresh);
    await waitFor(() => {
      expect(row.getByRole("button", { name: "Change" })).toBeEnabled();
    });
  });

  it("says when the list of fleets could not be read again", async () => {
    const { services, drawer, role } = await openFleetRole("Rui Barros");
    failReads("/fleets");
    void services.queryClient.invalidateQueries({
      queryKey: ["fleets", "directory"],
    });
    await expect(drawer.findByText(lastRead)).resolves.toBeVisible();
    expect(role).toBeEnabled();
  });

  it("shows the other roles when the fleets do not load", async () => {
    const reads = failReads("/fleets");
    const { user, drawer } = await openPersonAccess("Rui Barros");
    await drawer.findByRole("heading", {
      name: "This list of fleets did not load",
    });
    expect(drawer.getByRole("combobox", research)).toBeEnabled();
    reads.recover();
    await user.click(drawer.getByRole("button", again));
    await expect(drawer.findByRole("combobox", example)).resolves.toBeEnabled();
  });

  it("reads them only once the panel is open", async () => {
    const reads = countRequests(server.events, "/api/v1/fleets");
    await renderApp("/admin/people");
    expect(reads()).toBe(0);
  });

  it("asks nothing of an API without fleets, and shows nothing", async () => {
    const me = await json<{ features: string[] }>(await get("/me"));
    const features = me.features.filter((name) => name !== "fleetAccess");
    const reads = countRequests(server.events, "/api/v1/fleets");
    server.use(
      http.get("*/api/v1/me", () => HttpResponse.json({ ...me, features })),
    );
    const { drawer } = await openPersonAccess("Rui Barros");
    await drawer.findByRole("combobox", research);
    expect(drawer.queryByRole("region", section)).toBeNull();
    expect(drawer.queryByRole("alert")).toBeNull();
    expect(reads()).toBe(0);
  });

  it.each([
    ["a missing endpoint", {}, 404],
    ["an empty list", { items: [], nextCursor: null }, 200],
  ])("shows no section and no error for %s", async (_case, body, status) => {
    server.use(
      http.get("*/api/v1/fleets", () => HttpResponse.json(body, { status })),
    );
    const { drawer } = await openPersonAccess("Rui Barros");
    await drawer.findByRole("combobox", research);
    await waitFor(() => {
      expect(drawer.queryByRole("region", section)).toBeNull();
    });
    expect(drawer.queryByRole("alert")).toBeNull();
  });

  it("leaves out a fleet the reader does not manage", async () => {
    await changeFleetAccess(trainingFleet.id, {
      canManage: false,
      grants: [],
      people: [],
    });
    const { drawer } = await openFleetRole("Rui Barros");
    await waitFor(() => {
      expect(drawer.queryByText(/Training fleet/u)).toBeNull();
    });
  });

  it("leaves out a fleet the reader cannot read", async () => {
    failReads(trainingAccess, 403);
    const { drawer } = await openFleetRole("Rui Barros");
    await waitFor(() => {
      expect(drawer.queryByText(/Training fleet/u)).toBeNull();
    });
    expect(drawer.queryByRole("alert")).toBeNull();
  });

  it("offers no role to someone the fleet does not list", async () => {
    await changeFleetAccess(exampleFleet.id, { people: [] });
    const { role } = await openFleetRole("Noor Haddad");
    expect(role).toBeDisabled();
  });
});
