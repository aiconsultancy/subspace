import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { assert, describe, expect, it } from "vitest";

import { peopleKeys } from "@/integrations/people/keys.ts";
import { renderApp } from "@/test/render.tsx";

describe("project lead selection", () => {
  it("keeps a missing draft lead visible until another is selected", async () => {
    const user = userEvent.setup();
    const { services } = await renderApp("/projects/PLAT/settings");

    const select = await screen.findByRole("combobox", {
      name: "Project lead",
    });

    const options = within(select);
    await waitFor(() => {
      expect(options.getAllByRole("option").length).toBeGreaterThan(1);
    });
    const original = options.getByRole("option", { selected: true });
    const [next] = options.getAllByRole("option", { selected: false });

    assert.isDefined(next);
    await user.selectOptions(select, next);
    expect(screen.getByRole("button", { name: "Save details" })).toBeEnabled();

    services.queryClient.setQueryData(peopleKeys.users({ project: "PLAT" }), {
      items: [],
      nextCursor: null,
    });

    const unavailable = await options.findByRole("option", {
      name: /Unavailable lead/,
      selected: true,
    });

    expect(unavailable).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save details" })).toBeDisabled();
    await user.selectOptions(select, original);
    expect(screen.getByRole("button", { name: "Save details" })).toBeEnabled();
  });
});
