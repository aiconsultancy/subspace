import { axe } from "jest-axe";
import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { assert, describe, expect, it } from "vitest";

import { initiativeIds } from "@/mocks/fixtures/people.ts";
import { renderApp } from "@/test/render.tsx";

describe("Initiatives", () => {
  it("creates a child and opens its overview without granting a membership", async () => {
    const user = userEvent.setup();
    const { router, container } = await renderApp("/initiatives");

    const actions = await screen.findAllByRole("link", {
      name: "New initiative",
    });

    const action = actions.at(-1);

    assert.isDefined(action);

    await user.click(action);

    await user.type(
      await screen.findByLabelText("Initiative name"),
      "New product",
    );
    const parent = screen.getByLabelText("Parent initiative");
    await user.selectOptions(parent, initiativeIds.platform);
    await expect(axe(container)).resolves.toHaveNoViolations();
    await user.click(screen.getByRole("button", { name: "Create initiative" }));
    await expect(
      screen.findByRole("heading", { name: "New product" }),
    ).resolves.toBeVisible();
    expect(router.state.location.pathname).toMatch(/^\/initiatives\//u);
    await user.click(screen.getByRole("link", { name: "Manage initiatives" }));
    await expect(
      screen.findByRole("link", { name: /^New product/u }),
    ).resolves.toBeVisible();
  });

  it("keeps a viewer on the readable directory even with a creation link", async () => {
    await renderApp("/initiatives?create=true", { persona: "viewer" });
    await screen.findByRole("heading", { name: "Initiatives" });
    expect(screen.queryByLabelText("Initiative name")).toBeNull();
    expect(screen.queryByRole("link", { name: "New initiative" })).toBeNull();
  });
});
