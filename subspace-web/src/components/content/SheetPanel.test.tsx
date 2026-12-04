import { render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { tooBig, unreadable } from "@/lib/office/errors.ts";
import { SHEET_LIMIT_NOTE } from "@/lib/office/xlsx-workbook.ts";

import { SheetPanel } from "./SheetPanel.tsx";

import type { SheetModel } from "@/lib/office/sheet-grid.ts";
import type { WorkbookModel } from "@/lib/office/xlsx-workbook.ts";

const ONE_CELL: SheetModel = {
  columns: [{ label: "A", width: 64 }],
  rows: [
    {
      number: 1,
      cells: [
        {
          column: 1,
          text: "Item",
          bold: false,
          align: "left",
          rowSpan: 1,
          colSpan: 1,
        },
      ],
    },
  ],
  moreRows: true,
  moreColumns: false,
};

function workbook(sheet: () => Promise<SheetModel>): WorkbookModel {
  return { sheets: [{ name: "Totals" }], skipped: 0, sheet };
}

function renderPanel(model: WorkbookModel) {
  return render(
    <SheetPanel
      workbook={model}
      index={0}
      tabId="tab"
      panelId="panel"
      limitNote={SHEET_LIMIT_NOTE}
    />,
  );
}

describe("SheetPanel", () => {
  it("says while a sheet loads", () => {
    const { promise } = Promise.withResolvers<SheetModel>();

    renderPanel(workbook(async () => promise));

    expect(screen.getByRole("status")).toHaveTextContent("Loading Totals…");
  });

  it("notes a sheet cut short under its grid", async () => {
    const { container } = renderPanel(workbook(async () => ONE_CELL));

    await expect(
      screen.findByRole("region", { name: "Totals cells" }),
    ).resolves.toBeVisible();
    expect(
      screen.getByText(
        "This shows the first 1,000 rows and columns A to AX of each sheet. Download the file to see all of it.",
      ),
    ).toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("says when a sheet is too big", async () => {
    renderPanel(
      workbook(async () => {
        throw tooBig("expanded");
      }),
    );

    await expect(
      screen.findByText(
        "This sheet is too big to preview here. Download the file to see it.",
      ),
    ).resolves.toBeVisible();
  });

  it("says when a sheet cannot be read", async () => {
    renderPanel(
      workbook(async () => {
        throw unreadable("damaged");
      }),
    );

    await expect(
      screen.findByText(
        "Subspace couldn’t read this sheet. Download the file to see it.",
      ),
    ).resolves.toBeVisible();
  });
});
