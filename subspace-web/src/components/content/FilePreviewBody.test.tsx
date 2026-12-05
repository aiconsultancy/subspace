import { screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { createRef, useState } from "react";
import { describe, expect, it } from "vitest";

import { buildWorkbook, sheetXml } from "@/test/office-fixtures.ts";

import { renderContent } from "./content-test-render.tsx";
import { FilePreviewBody } from "./FilePreviewBody.tsx";
import {
  OfficeLoadersContext,
  loadWordPreview,
  loadWorkbookReader,
} from "./office-loaders.ts";

import type { OfficeLoaders } from "./office-loaders.ts";
import type { FilePreview } from "./use-file-preview.ts";

const ROW = '<row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c></row>';

function file(id: string, name: string) {
  return {
    kind: "file",
    url: `/api/v1/issues/attachments/00000000-0000-4000-8000-00000000000${id}`,
    name,
    contentType: null,
    sizeBytes: null,
  } as const;
}

async function workbook(names: readonly string[]): Promise<FilePreview> {
  const bytes = await buildWorkbook({
    sheets: names.map((name) => ({ name, xml: sheetXml(ROW) })),
  });

  const blob = new Blob([bytes.slice()]);

  return {
    blob,
    name: "book.xlsx",
    contentType: null,
    sizeBytes: blob.size,
    choice: { kind: "xlsx" },
    text: null,
  };
}

/** Loaders that read the first Word file and leave the next one preparing. */
function readsFirstOnly(): OfficeLoaders {
  const { promise } = Promise.withResolvers<never>();
  let loads = 0;

  return {
    loadWordPreview: async () => {
      loads += 1;

      return loads === 1 ? loadWordPreview() : promise;
    },
    loadWorkbookReader,
  };
}

function wordFile(text: string): FilePreview {
  const blob = new Blob([text]);

  return {
    blob,
    name: "brief.docx",
    contentType: null,
    sizeBytes: blob.size,
    choice: { kind: "docx" },
    text: null,
  };
}

function body(item: ReturnType<typeof file>, preview: FilePreview) {
  return (
    <FilePreviewBody
      item={item}
      title={item.name}
      preview={preview}
      image={{
        zoom: null,
        onFitScale: () => {},
        onToggle: () => {},
        region: createRef(),
      }}
      showSource={false}
      download={{ downloading: false, onDownload: () => {} }}
    />
  );
}

interface Shown {
  readonly item: ReturnType<typeof file>;
  readonly preview: FilePreview;
}

/** The viewer moving from one cached file to the next. */
function Viewer({ files }: { readonly files: readonly [Shown, Shown] }) {
  const [shown, setShown] = useState(files[0]);

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setShown(files[1]);
        }}
      >
        Next file
      </button>
      {body(shown.item, shown.preview)}
    </>
  );
}

describe("FilePreviewBody", () => {
  it("starts each workbook on its first sheet", async () => {
    const user = userEvent.setup();
    const plan = file("1", "plan.xlsx");
    const notes = file("2", "notes.xlsx");
    const planBook = await workbook(["Budget", "Notes", "Plan"]);
    const notesBook = await workbook(["Summary"]);

    const { container } = await renderContent(
      <Viewer
        files={[
          { item: plan, preview: planBook },
          { item: notes, preview: notesBook },
        ]}
      />,
    );

    await user.click(await screen.findByRole("tab", { name: "Plan" }));
    await user.click(screen.getByRole("button", { name: "Next file" }));

    const tabs = await screen.findByRole("tablist", {
      name: "Sheets in notes.xlsx",
    });

    await expect(
      within(tabs).findByRole("tab", { name: "Summary" }),
    ).resolves.toHaveAttribute("aria-selected", "true");
    await expect(
      screen.findByRole("region", { name: "Summary cells" }),
    ).resolves.toBeVisible();
    await expect(axe(container)).resolves.toHaveNoViolations();
  });

  it("does not carry a Word file's failure to the next file", async () => {
    const user = userEvent.setup();

    await renderContent(
      <OfficeLoadersContext value={readsFirstOnly()}>
        <Viewer
          files={[
            { item: file("3", "broken.docx"), preview: wordFile("not Word") },
            { item: file("4", "brief.docx"), preview: wordFile("waits") },
          ]}
        />
      </OfficeLoadersContext>,
    );

    await screen.findByText(
      "Subspace couldn't read this file to preview it. Download it to open it in its own app.",
    );
    await user.click(screen.getByRole("button", { name: "Next file" }));

    await expect(screen.findByRole("status")).resolves.toHaveTextContent(
      "Preparing brief.docx…",
    );
  });
});
