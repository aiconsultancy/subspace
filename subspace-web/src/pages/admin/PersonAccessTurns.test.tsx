import { screen, waitFor, within } from "@testing-library/react";
import { http } from "msw";
import { describe, expect, it, onTestFinished } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { server } from "@/test/msw-server.ts";
import { openProjectRole, openRole } from "@/test/person-access.ts";

const change = { name: "Change" };

/** Holds every write to `path` until `release`, then lets it through. */
function hold(path: string) {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();

  onTestFinished(() => {
    release();
  });
  server.use(
    http.put(path, async () => {
      await held;
    }),
  );

  return release;
}

describe("roles confirmed before the last one is answered", () => {
  it("do not wait for another initiative", async () => {
    hold(`*/api/v1/initiatives/${initiativeIds.platform}/members/:userId`);
    const opened = await openRole("Rui Barros", "Platform launch");
    const { user, drawer, role } = opened;
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await user.selectOptions(
      drawer.getByRole("combobox", { name: "Research" }),
      "Viewer",
    );
    await user.click(
      within(drawer.getByRole("group", { name: /Research/u })).getByRole(
        "button",
        change,
      ),
    );
    await waitFor(() => {
      expect(drawer.queryByRole("group", { name: /Research/u })).toBeNull();
    });
    // The first still waits for its answer.
    expect(role).toBeDisabled();
  });

  it("are both saved for two people on one project", async () => {
    const release = hold("*/api/v1/projects/:id/members/:userId");
    const { user, drawer, role } = await openProjectRole();
    await user.selectOptions(role, "Viewer");
    await user.click(drawer.getByRole("button", change));
    await user.click(drawer.getByRole("button", { name: "Done" }));
    await user.click(
      await screen.findByRole("button", {
        name: "Change access for Rui Barros",
      }),
    );

    const rui = within(
      await screen.findByRole("dialog", { name: /Rui Barros/u }),
    );

    await user.selectOptions(
      await rui.findByRole("combobox", { name: "Project" }),
      "Platform API (PLAT)",
    );

    const second = await rui.findByRole("combobox", {
      name: "Direct project role",
    });

    await user.selectOptions(second, "Viewer");
    await user.click(rui.getByRole("button", change));
    release();
    await waitFor(() => {
      expect(rui.queryByRole("button", change)).toBeNull();
    });
    expect(rui.queryByRole("alert")).toBeNull();
    expect(second).toHaveValue("viewer");
  });
});
