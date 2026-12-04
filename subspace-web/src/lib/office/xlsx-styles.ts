import { builtInFormat } from "./number-format.ts";
import { childElements, elementsByName, firstChild, isOn } from "./ooxml.ts";

/**
 * Reads what a preview needs from a workbook's `styles.xml`: each cell
 * style's number format, whether its font is bold, and its horizontal
 * alignment.
 */

export type CellAlign = "center" | "left" | "right";

/** How a cell style shows its value. */
export interface CellStyle {
  readonly format: string;
  readonly bold: boolean;
  /** `null` leaves the alignment to the value: text left, numbers right. */
  readonly align: CellAlign | null;
}

/** The style of a cell that names none. */
export const PLAIN_STYLE: CellStyle = {
  format: "General",
  bold: false,
  align: null,
};

function alignOf(horizontal: string | null): CellAlign | null {
  if (horizontal === null) return null;

  if (horizontal.startsWith("center")) return "center";

  return horizontal === "left" || horizontal === "right" ? horizontal : null;
}

function readCustomFormats(document: Document): Map<number, string> {
  const formats = new Map<number, string>();

  for (const element of elementsByName(document, "numFmt")) {
    const id = Number(element.getAttribute("numFmtId"));
    const code = element.getAttribute("formatCode");

    if (Number.isInteger(id) && code !== null) formats.set(id, code);
  }

  return formats;
}

function readBoldFonts(document: Document): boolean[] {
  const [fonts] = elementsByName(document, "fonts");

  if (fonts === undefined) return [];

  return childElements(fonts, "font").map((font) => {
    const bold = firstChild(font, "b");

    return bold !== null && isOn(bold.getAttribute("val"), true);
  });
}

/** The cell styles (`cellXfs`) of a parsed `styles.xml`, by index. */
export function readCellStyles(document: Document): CellStyle[] {
  const [cellFormats] = elementsByName(document, "cellXfs");

  if (cellFormats === undefined) return [];

  const custom = readCustomFormats(document);
  const bold = readBoldFonts(document);

  return childElements(cellFormats, "xf").map((xf) => {
    const formatId = Number(xf.getAttribute("numFmtId") ?? "0");
    const fontId = Number(xf.getAttribute("fontId") ?? "0");

    return {
      format: custom.get(formatId) ?? builtInFormat(formatId),
      bold: bold[fontId] ?? false,
      align: alignOf(
        firstChild(xf, "alignment")?.getAttribute("horizontal") ?? null,
      ),
    };
  });
}
