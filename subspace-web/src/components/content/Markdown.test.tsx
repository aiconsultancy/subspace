import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sampleFileUrl, sampleFiles } from "@/mocks/fixtures/files.ts";

import { renderContent } from "./content-test-render.tsx";
import { Markdown } from "./Markdown.tsx";

function samplePlan() {
  const plan = sampleFiles.find((file) => file.fileName === "release-plan.md");

  if (plan === undefined) throw new Error("No sample plan.");

  return plan;
}

function sampleImage() {
  const file = sampleFiles.find(({ area }) => area === "media");

  if (file === undefined) throw new Error("No sample embedded image.");

  return file;
}

async function renderMarkdown(source: string) {
  return renderContent(<Markdown source={source} />);
}

describe("Markdown", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("opens a link into the app in the folder it is served from", async () => {
    vi.stubEnv("BASE_URL", "/subspace/demo/");
    await renderMarkdown(
      "[the board](/issues?layout=board) and [a guide](https://example.com/a)",
    );

    expect(screen.getByRole("link", { name: "the board" })).toHaveAttribute(
      "href",
      "/subspace/demo/issues?layout=board",
    );
    expect(screen.getByRole("link", { name: /^a guide/u })).toHaveAttribute(
      "href",
      "https://example.com/a",
    );
  });

  it("shifts headings, shows raw HTML as text and tiles keys", async () => {
    await renderMarkdown(
      "# Plan\n\n<b>bold?</b> PLAT-1 and `PLAT-2` and PLAT-404.",
    );

    expect(
      screen.getByRole("heading", { level: 3, name: "Plan" }),
    ).toBeVisible();
    expect(screen.getByText(/<b>bold\?<\/b>/u)).toBeVisible();
    await expect(
      screen.findByRole("link", { name: "PLAT-1" }),
    ).resolves.toBeVisible();
    expect(screen.queryByRole("link", { name: "PLAT-2" })).toBeNull();
    expect(screen.queryByRole("link", { name: "PLAT-404" })).toBeNull();
  });

  it("tiles a pull request's address and keeps the link to an unknown one", async () => {
    const address = "https://github.com/marsh/tracker/pull";

    await renderContent(<Markdown source={`${address}/43 ${address}/999`} />);

    await expect(
      screen.findByRole("link", { name: "marsh/tracker#43" }),
    ).resolves.toHaveAttribute("href", `${address}/43`);
    expect(
      screen.getByRole("link", { name: `${address}/999` }),
    ).toHaveAttribute("href", `${address}/999`);
  });

  it("renders tables without stray text between rows and cells", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});

    await renderMarkdown("| Ring | Share |\n| --- | ---: |\n| Canary | 5% |");

    const table = screen.getByRole("table");

    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(within(table).getByRole("cell", { name: "5%" })).toHaveAttribute(
      "align",
      "right",
    );
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });

  it("lets the keyboard reach tables and code blocks, which scroll sideways", async () => {
    await renderMarkdown(
      "| Ring | Share |\n| --- | --- |\n| Canary | 5% |\n\n```\nmake check\n```",
    );

    expect(screen.getByRole("group", { name: "Table" })).toHaveAttribute(
      "tabindex",
      "0",
    );
    expect(screen.getByRole("group", { name: "Code block" })).toHaveAttribute(
      "tabindex",
      "0",
    );
  });

  it.each([sampleFileUrl(samplePlan()), `subspace-media:${samplePlan().id}`])(
    "opens the issue file %s in the viewer",
    async (destination) => {
      const user = userEvent.setup();

      await renderMarkdown(`See the [plan](${destination}).`);
      await user.click(screen.getByRole("link", { name: "plan" }));

      const dialog = await screen.findByRole("dialog", {
        name: "release-plan.md",
      });

      await expect(
        within(dialog).findByRole("heading", { name: "Release plan" }),
      ).resolves.toBeVisible();
    },
  );

  it.each(["subspace-media", "nett-media"])(
    "loads a %s image and opens the viewer",
    async (scheme) => {
      const user = userEvent.setup();
      const file = sampleImage();

      await renderMarkdown(`![Design screenshot](${scheme}:${file.id})`);

      const image = await screen.findByRole("img", {
        name: "Design screenshot",
      });

      expect(image).toBeVisible();
      await user.click(
        screen.getByRole("button", { name: "Design screenshot" }),
      );

      const viewer = await screen.findByRole("dialog");

      await expect(
        within(viewer).findByRole("img", { name: file.fileName }),
      ).resolves.toBeVisible();
    },
  );

  it("opens a linked image without embedding it", async () => {
    const user = userEvent.setup();
    const file = sampleImage();

    await renderMarkdown(`[Design screenshot](subspace-media:${file.id})`);
    expect(screen.queryByRole("img", { name: "Design screenshot" })).toBeNull();

    await user.click(screen.getByRole("link", { name: "Design screenshot" }));

    const viewer = await screen.findByRole("dialog");
    await expect(
      within(viewer).findByRole("img", { name: file.fileName }),
    ).resolves.toBeVisible();
  });

  it("has no accessibility violations", async () => {
    const { container } = await renderMarkdown(
      "# Notes\n\n- PLAT-1\n- D-00001-PLAT\n\n| A | B |\n| - | - |\n| 1 | 2 |\n",
    );

    await screen.findByRole("link", { name: "D-00001-PLAT" });

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
