import { unreadable } from "./errors.ts";
import { STOP_READING } from "./office-zip.ts";

import type { OfficeZip } from "./office-zip.ts";

/**
 * Reads a worksheet part as it inflates, keeping only the rows a preview
 * shows, so a long sheet stays quick and small. Past the row limit the
 * rows are skipped, not kept, while the reader goes on to the merge
 * declarations after them; it stops inflating once those are read, or once
 * it has the most merges a preview reads.
 */

export interface SheetText {
  /** The worksheet XML up to the row limit, closed so it parses. */
  readonly xml: string;
  /** The sheet has rows past the limit. */
  readonly moreRows: boolean;
  /** The `ref` of each merge declaration, in order, up to the merge limit. */
  readonly mergeRefs: readonly string[];
}

export interface SheetStreamLimits {
  readonly maxRows: number;
  readonly maxMerges: number;
}

/** The tags the reader watches, with any namespace prefix. */
const TAGS =
  /<(\/?)((?:[\w.-]+:)?)(mergeCell|mergeCells|row)(?=[\s/>])([^>]*)>/gu;

const ROW_NUMBER = /(?:^|\s)r\s*=\s*["'](\d+)["']/u;
const MERGE_REF = /(?:^|\s)ref\s*=\s*["']([^"']*)["']/u;

/** Collects the kept text, the merges and the row count across chunks. */
class SheetScanner {
  public readonly kept: string[] = [];
  public readonly mergeRefs: string[] = [];
  public moreRows = false;
  /** Nothing after the last scan is needed. */
  public stopped = false;
  private lastRow = 0;
  private readonly limits: SheetStreamLimits;

  public constructor(limits: SheetStreamLimits) {
    this.limits = limits;
  }

  /** Scans complete text; returns `STOP_READING` when nothing after it is needed. */
  public scan(text: string): typeof STOP_READING | undefined {
    if (this.stopped) return STOP_READING;

    for (const match of text.matchAll(TAGS)) {
      const [, closing = "", , tag = "", attributes = ""] = match;

      if (!this.moreRows && closing === "" && tag === "row") {
        this.lastRow = Number(
          ROW_NUMBER.exec(attributes)?.[1] ?? this.lastRow + 1,
        );

        if (this.lastRow > this.limits.maxRows) {
          this.kept.push(text.slice(0, match.index));
          this.moreRows = true;
        }
      } else if (closing === "" && tag === "mergeCell") {
        if (this.mergeRefs.length < this.limits.maxMerges) {
          this.mergeRefs.push(MERGE_REF.exec(attributes)?.[1] ?? "");
        } else if (this.moreRows) {
          return this.stop();
        }
      } else if (this.moreRows && closing === "/" && tag === "mergeCells") {
        return this.stop();
      }
    }

    if (!this.moreRows) this.kept.push(text);

    return undefined;
  }

  private stop(): typeof STOP_READING {
    this.stopped = true;

    return STOP_READING;
  }
}

/** The qualified name of the first element with this local name, such as `x:sheetData`. */
function qualifiedName(xml: string, localName: string): string | null {
  const match = new RegExp(
    String.raw`<((?:[\w.-]+:)?${localName})(?=[\s/>])`,
    "u",
  ).exec(xml);

  return match?.[1] ?? null;
}

/** Reads a worksheet part within the row and merge limits. */
export async function readSheetText(
  zip: OfficeZip,
  path: string,
  limits: SheetStreamLimits,
): Promise<SheetText> {
  const decoder = new TextDecoder("utf-8");
  const scanner = new SheetScanner(limits);
  let carry = "";

  /*
   * XML forbids a raw `<` in text and attributes, so everything before the
   * last `<` of a chunk holds only complete tags; the rest waits for the
   * next chunk.
   */
  await zip.read(path, (chunk) => {
    const text = carry + decoder.decode(chunk, { stream: true });
    const boundary = text.lastIndexOf("<");
    const ready = boundary <= 0 ? "" : text.slice(0, boundary);

    carry = boundary <= 0 ? text : text.slice(boundary);

    return scanner.scan(ready);
  });

  if (!scanner.stopped) scanner.scan(carry + decoder.decode());

  const kept = scanner.kept.join("");
  const { mergeRefs } = scanner;

  if (!scanner.moreRows) return { xml: kept, moreRows: false, mergeRefs };

  const worksheet = qualifiedName(kept, "worksheet");
  const sheetData = qualifiedName(kept, "sheetData");

  if (worksheet === null || sheetData === null)
    throw unreadable("The sheet has no rows.");

  return {
    xml: `${kept}</${sheetData}></${worksheet}>`,
    moreRows: true,
    mergeRefs,
  };
}
