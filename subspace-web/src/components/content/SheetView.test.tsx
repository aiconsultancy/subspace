import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { PreviewLoadError } from "@/lib/office/errors.ts";
import { buildWorkbook, sheetXml } from "@/test/office-fixtures.ts";

import { renderContent } from "./content-test-render.tsx";
import {
  OfficeLoadersContext,
  loadWordPreview,
  loadWorkbookReader,
} from "./office-loaders.ts";
import { SheetView } from "./SheetView.tsx";

import type { OfficeLoaders } from "./office-loaders.ts";

const FILE = {
  kind: "file",
  url: "/api/v1/issues/attachments/00000000-0000-4000-8000-000000000001",
  name: "plan.xlsx",
  contentType: null,
  sizeBytes: null,
} as const;

const ROW = '<row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row>';

const LOADERS: OfficeLoaders = { loadWordPreview, loadWorkbookReader };

/** Loaders whose first workbook load fails, as when the previewer's chunk is missing. */
function failingOnce(): OfficeLoaders {
  let failures = 1;

  return {
    loadWordPreview,
    loadWorkbookReader: async () => {
      if (failures > 0) {
        failures -= 1;

        throw new PreviewLoadError(new Error("offline"));
      }

      return loadWorkbookReader();
    },
  };
}

async function workbookBlob(...specs: Parameters<typeof buildWorkbook>) {
  return new Blob([(await buildWorkbook(...specs)).slice()]);
}

function renderSheetView(blob: Blob, loaders = LOADERS) {
  return renderContent(
    <OfficeLoadersContext value={loaders}>
      <SheetView
        item={FILE}
        blob={blob}
        title="plan.xlsx"
        downloading={false}
        onDownload={() => {}}
      />
    </OfficeLoadersContext>,
  );
}

async function threeSheets() {
  await renderSheetView(
    await workbookBlob({
      sheets: [
        { name: "Budget", xml: sheetXml(ROW) },
        { name: "Notes", xml: sheetXml("") },
        { name: "Plan", xml: sheetXml(ROW) },
      ],
    }),
  );

  return screen.findByRole("tab", { name: "Budget" });
}

describe("SheetView", () => {
  it("shows a tab per visible sheet, the grid and the hidden-sheet note", async () => {
    const blob = await workbookBlob({
      sheets: [
        { name: "Budget", xml: sheetXml(ROW) },
        { name: "Notes", xml: sheetXml("") },
        { name: "Workings", xml: sheetXml(ROW), state: "hidden" },
      ],
    });

    const { container } = await renderSheetView(blob);

    const tabs = await screen.findByRole("tablist", {
      name: "Sheets in plan.xlsx",
    });

    expect(
      within(tabs)
        .getAllByRole("tab")
        .map((tab) => tab.textContent),
    ).toStrictEqual(["Budget", "Notes"]);
    expect(within(tabs).getByRole("tab", { name: "Budget" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(
      screen.findByRole("region", { name: "Budget cells" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByText(
        "1 hidden or chart sheet isn’t shown. Download the file to see it.",
      ),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("moves along the tabs with the arrows (wrapping), Home and End", async () => {
    const user = userEvent.setup();
    const budget = await threeSheets();
    const plan = screen.getByRole("tab", { name: "Plan" });

    budget.focus();
    await user.keyboard("{ArrowLeft}");

    expect(plan).toHaveFocus();

    await user.keyboard("{ArrowRight}");

    expect(budget).toHaveFocus();

    await user.keyboard("{End}");

    expect(plan).toHaveFocus();

    await user.keyboard("{Home}");

    expect(budget).toHaveFocus();
  });

  it("selects a tab with Enter and says when its sheet is empty", async () => {
    const user = userEvent.setup();
    const budget = await threeSheets();

    budget.focus();
    await user.keyboard("{ArrowRight}{Enter}");

    const notes = screen.getByRole("tab", { name: "Notes" });

    expect(notes).toHaveAttribute("aria-selected", "true");
    expect(notes).toHaveAttribute("tabindex", "0");
    expect(budget).toHaveAttribute("tabindex", "-1");
    await expect(
      screen.findByText("This sheet is empty."),
    ).resolves.toBeVisible();
  });

  it("says when a workbook has no sheets to show", async () => {
    const blob = await workbookBlob({
      sheets: [
        { name: "Hidden one", xml: sheetXml(ROW), state: "hidden" },
        { name: "Hidden two", xml: sheetXml(ROW), state: "veryHidden" },
      ],
    });

    await renderSheetView(blob);

    await expect(
      screen.findByText("This workbook has no sheets to show."),
    ).resolves.toBeVisible();
    expect(
      screen.getByText(
        "2 hidden or chart sheets aren’t shown. Download the file to see them.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("tablist")).toBeNull();
  });

  it("shows the unreadable file card for a damaged workbook", async () => {
    await renderSheetView(new Blob(["not a workbook"]));

    await expect(
      screen.findByText(
        "Subspace couldn't read this file to preview it. Download it to open it in its own app.",
      ),
    ).resolves.toBeVisible();
    expect(screen.getByRole("button", { name: "Download" })).toBeVisible();
  });

  it("offers Try again when the previewer did not load, reusing the bytes", async () => {
    const user = userEvent.setup();

    const blob = await workbookBlob({
      sheets: [{ name: "Budget", xml: sheetXml(ROW) }],
    });

    await renderSheetView(blob, failingOnce());

    const alert = await screen.findByRole("alert");

    expect(alert).toHaveTextContent("plan.xlsx didn’t open");
    expect(alert).toHaveTextContent(
      "The preview didn’t load. Check your connection, then try again.",
    );

    await user.click(within(alert).getByRole("button", { name: "Try again" }));

    await expect(
      screen.findByRole("tab", { name: "Budget" }),
    ).resolves.toBeVisible();
  });
});
