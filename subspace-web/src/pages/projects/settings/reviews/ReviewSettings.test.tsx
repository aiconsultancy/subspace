import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { call, send } from "@/test/mock-requests.ts";
import { renderApp } from "@/test/render.tsx";

const path = "/projects/PLAT/settings";
const endpoint = "/projects/PLAT/code-reviews";

async function open() {
  const user = userEvent.setup();
  await renderApp(path);

  const panel = within(await screen.findByRole("region", { name: "Reviews" }));
  await panel.findByRole("checkbox", { name: "Defects" });

  return { user, panel };
}

const saved = async () => (await call(endpoint)).body;

describe("project reviews", () => {
  it("turns a ready-made review on, adds one in the project's words and saves both", async () => {
    const { user, panel } = await open();
    await user.click(panel.getByRole("checkbox", { name: "Tests" }));
    await user.selectOptions(
      panel.getByRole("combobox", { name: "Model for Tests" }),
      "GPT Sol",
    );
    await user.click(panel.getByRole("button", { name: "Add a review" }));
    expect(panel.getByRole("textbox", { name: "Name 2" })).toHaveFocus();
    await user.keyboard("Accessibility");
    expect(panel.getByRole("button", { name: "Save reviews" })).toBeDisabled();
    await user.type(
      panel.getByRole("textbox", { name: "What to check 2" }),
      "Use it with the keyboard only.",
    );
    await user.selectOptions(
      panel.getByRole("combobox", { name: "Model for Accessibility" }),
      "OpenCode model",
    );
    await user.type(
      panel.getByRole("textbox", { name: "OpenCode model for Accessibility" }),
      "example/model-1, example/model-2",
    );
    await user.click(panel.getByRole("button", { name: "Save reviews" }));
    await panel.findByText("Reviews saved.");
    await expect(saved()).resolves.toMatchObject({
      version: 2,
      reviews: [
        { name: "defect-review", models: ["opus", "sol"], instructions: null },
        { name: "thermo-nuclear-code-quality-review", models: ["opus"] },
        { name: "Plain English", models: ["opus"] },
        {
          name: "thermo-nuclear-test-review",
          models: ["sol"],
          instructions: null,
        },
        {
          name: "Accessibility",
          models: ["example/model-1", "example/model-2"],
          instructions: "Use it with the keyboard only.",
        },
      ],
    });
    await expect(
      axe(screen.getByRole("region", { name: "Reviews" })),
    ).resolves.toHaveNoViolations();
  });

  it("keeps a saved review that it has no words for", async () => {
    const unknown = {
      name: "future-review",
      models: ["example/model-1"],
      instructions: null,
    };

    await send("PUT", endpoint, { version: 1, reviews: [unknown] });
    const { user, panel } = await open();
    expect(
      panel.getByRole("checkbox", { name: "future-review" }),
    ).toBeChecked();
    await user.click(panel.getByRole("checkbox", { name: "Defects" }));
    await user.click(panel.getByRole("button", { name: "Save reviews" }));
    await panel.findByText("Reviews saved.");
    await expect(saved()).resolves.toMatchObject({
      reviews: [unknown, { name: "defect-review", models: ["opus"] }],
    });
  });

  it("keeps unsaved edits when the project changes elsewhere", async () => {
    const { user, panel } = await open();
    await user.click(panel.getByRole("checkbox", { name: "Defects" }));
    await send("PUT", endpoint, { version: 1, reviews: [] });
    await user.click(panel.getByRole("button", { name: "Save reviews" }));

    const keep = await panel.findByRole("button", {
      name: "Keep my review edits",
    });

    expect(panel.getByRole("button", { name: "Save reviews" })).toBeDisabled();
    await user.click(keep);
    await user.click(panel.getByRole("button", { name: "Save reviews" }));
    await panel.findByText("Reviews saved.");
    await expect(saved()).resolves.toMatchObject({
      version: 3,
      reviews: [
        { name: "thermo-nuclear-code-quality-review" },
        { name: "Plain English" },
      ],
    });
  });

  it("shows the reviews to a person who cannot change them", async () => {
    await renderApp(path, { persona: "contributor" });

    const panel = within(
      await screen.findByRole("region", { name: "Reviews" }),
    );

    await expect(
      panel.findByRole("checkbox", { name: "Defects" }),
    ).resolves.toBeDisabled();
    expect(panel.queryByRole("button", { name: "Save reviews" })).toBeNull();
  });
});
