import { screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it } from "vitest";

import { buildRows, MergeMap } from "@/lib/office/sheet-grid.ts";

import { renderContent } from "./content-test-render.tsx";
import { SheetGrid } from "./SheetGrid.tsx";

import type { CellValue, SheetModel } from "@/lib/office/sheet-grid.ts";

function makeLargeSheet(rowCount: number, merges?: MergeMap): SheetModel {
  const columns = [
    { label: "A", width: 80 },
    { label: "B", width: 80 },
  ];

  const values = new Map<string, CellValue>();

  for (let row = 1; row <= rowCount; row++) {
    values.set(`${row}:1`, {
      text: `Row ${row}`,
      bold: false,
      align: "left",
    });
    values.set(`${row}:2`, {
      text: `Value ${row}`,
      bold: false,
      align: "right",
    });
  }

  return {
    columns,
    rows: buildRows(values, merges ?? new MergeMap(rowCount, 2), rowCount, 2),
    moreRows: false,
    moreColumns: false,
  };
}

describe("SheetGrid", () => {
  it("virtualises rows for large sheets while keeping accessible table semantics", async () => {
    const sheet = makeLargeSheet(1000);

    await renderContent(<SheetGrid name="Large" sheet={sheet} />);

    const region = screen.getByRole("region", { name: "Large cells" });
    const table = within(region).getByRole("table");

    expect(table).toHaveAttribute("aria-rowcount", "1001");

    const renderedRows = within(table).getAllByRole("row");

    // Header row + only the virtualised window + overscan (far fewer than 1,000).
    expect(renderedRows.length).toBeGreaterThan(10);
    expect(renderedRows.length).toBeLessThan(80);
    expect(
      within(table).getByRole("cell", { name: "Row 1" }),
    ).toBeInTheDocument();
    expect(
      within(table).queryByRole("cell", { name: "Row 999" }),
    ).not.toBeInTheDocument();
  });

  it("passes accessibility checks for a virtualised large sheet", async () => {
    const sheet = makeLargeSheet(1000);

    const { container } = await renderContent(
      <SheetGrid name="Large" sheet={sheet} />,
    );

    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("expands the virtualised window to keep multi-row rowSpan merges intact", async () => {
    const merges = new MergeMap(200, 2);

    // Span across the initial viewport + overscan edge (around rows 35..48).
    merges.add({ top: 35, left: 1, bottom: 48, right: 1 });

    const sheet = makeLargeSheet(200, merges);

    const { container } = await renderContent(
      <SheetGrid name="Merged" sheet={sheet} />,
    );

    const table = screen.getByRole("table");
    const anchor = within(table).getByRole("cell", { name: "Row 35" });

    expect(anchor).toHaveAttribute("rowspan", "14");
    expect(
      within(table).getByRole("rowheader", { name: "48" }),
    ).toBeInTheDocument();

    await expect(axe(container)).resolves.toHaveNoViolations();
  });
});
