import JSZip from "jszip";

/**
 * Builds small Word and Excel packages for the tests, with JSZip, so no
 * binary fixtures are committed. Used by the tests and the mock API only.
 */

export type PackageFiles = Readonly<Record<string, Uint8Array | string>>;

/** A zip package of the given files, deflated. */
export async function buildZip(files: PackageFiles): Promise<Uint8Array> {
  const zip = new JSZip();

  for (const [name, content] of Object.entries(files)) zip.file(name, content);

  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

const RELATIONSHIPS_NS =
  "http://schemas.openxmlformats.org/package/2006/relationships";

const DOCUMENT_RELATIONSHIPS =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships";

const SHEET_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

/** A relationships part. */
export function relationshipsXml(
  relationships: readonly {
    id: string;
    type: string;
    target: string;
    external?: boolean;
  }[],
): string {
  const items = relationships
    .map(
      ({ id, type, target, external }) =>
        `<Relationship Id="${id}" Type="${DOCUMENT_RELATIONSHIPS}/${type}" Target="${target}"${external === true ? ' TargetMode="External"' : ""}/>`,
    )
    .join("");

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="${RELATIONSHIPS_NS}">${items}</Relationships>`;
}

/** A worksheet part around some `<row>` markup, with optional parts after the rows. */
export function sheetXml(rows: string, after = "", before = ""): string {
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${SHEET_NS}" xmlns:r="${DOCUMENT_RELATIONSHIPS}">${before}<sheetData>${rows}</sheetData>${after}</worksheet>`;
}

export interface SheetSpec {
  readonly name: string;
  /** A worksheet part's XML; leave out for a sheet whose part is missing. */
  readonly xml?: string;
  readonly state?: "hidden" | "veryHidden";
  /** The relationship type, `worksheet` unless given (`chartsheet`). */
  readonly type?: string;
}

export interface WorkbookSpec {
  readonly sheets: readonly SheetSpec[];
  /** Shared strings, each a `<si>` body such as `<t>Text</t>`. */
  readonly strings?: readonly string[];
  /** A whole `styles.xml`. */
  readonly styles?: string;
  readonly date1904?: boolean;
}

/** The parts of a small workbook. */
export function workbookFiles(spec: WorkbookSpec): Record<string, string> {
  const files: Record<string, string> = {
    "[Content_Types].xml":
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    "_rels/.rels": relationshipsXml([
      { id: "rId1", type: "officeDocument", target: "xl/workbook.xml" },
    ]),
  };

  const relationships = spec.sheets.map((sheet, index) => ({
    id: `rId${index + 1}`,
    type: sheet.type ?? "worksheet",
    target: `worksheets/sheet${index + 1}.xml`,
  }));

  for (const [index, sheet] of spec.sheets.entries()) {
    if (sheet.xml !== undefined)
      files[`xl/worksheets/sheet${index + 1}.xml`] = sheet.xml;
  }

  if (spec.strings !== undefined) {
    relationships.push({
      id: "rIdStrings",
      type: "sharedStrings",
      target: "sharedStrings.xml",
    });
    files["xl/sharedStrings.xml"] =
      `<sst xmlns="${SHEET_NS}">${spec.strings.map((item) => `<si>${item}</si>`).join("")}</sst>`;
  }

  if (spec.styles !== undefined) {
    relationships.push({
      id: "rIdStyles",
      type: "styles",
      target: "styles.xml",
    });
    files["xl/styles.xml"] = spec.styles;
  }

  const sheets = spec.sheets
    .map(
      (sheet, index) =>
        `<sheet name="${sheet.name}" sheetId="${index + 1}" r:id="rId${index + 1}"${sheet.state === undefined ? "" : ` state="${sheet.state}"`}/>`,
    )
    .join("");

  files["xl/workbook.xml"] =
    `<workbook xmlns="${SHEET_NS}" xmlns:r="${DOCUMENT_RELATIONSHIPS}"><workbookPr${spec.date1904 === true ? ' date1904="1"' : ""}/><sheets>${sheets}</sheets></workbook>`;
  files["xl/_rels/workbook.xml.rels"] = relationshipsXml(relationships);

  return files;
}

/** A small workbook package. */
export async function buildWorkbook(spec: WorkbookSpec): Promise<Uint8Array> {
  return buildZip(workbookFiles(spec));
}

/** A small Word package whose body holds the given paragraphs' XML. */
export async function buildDocument(
  body: string,
  extra: PackageFiles = {},
): Promise<Uint8Array> {
  return buildZip({
    "[Content_Types].xml":
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
    "_rels/.rels": relationshipsXml([
      { id: "rId1", type: "officeDocument", target: "word/document.xml" },
    ]),
    "word/document.xml": `<w:document xmlns:w="${WORD_NS}"><w:body>${body}</w:body></w:document>`,
    ...extra,
  });
}

const CENTRAL_SIGNATURE = [80, 75, 1, 2] as const;
const LOCAL_SIGNATURE = [80, 75, 3, 4] as const;

function matchesAt(
  bytes: Uint8Array,
  at: number,
  signature: readonly number[],
): boolean {
  return signature.every((byte, offset) => bytes[at + offset] === byte);
}

/**
 * Rewrites the uncompressed size an entry declares, in its local header and
 * its central directory record, to make a package that lies about its sizes.
 */
export function withDeclaredSize(
  source: Uint8Array,
  name: string,
  size: number,
): Uint8Array {
  const bytes = source.slice();
  const view = new DataView(bytes.buffer);
  const encoded = new TextEncoder().encode(name);

  const nameMatches = (start: number) =>
    encoded.every((byte, offset) => bytes[start + offset] === byte);

  for (let at = 0; at + 46 < bytes.length; at++) {
    if (matchesAt(bytes, at, LOCAL_SIGNATURE) && nameMatches(at + 30)) {
      view.setUint32(at + 22, size, true);
    }

    if (matchesAt(bytes, at, CENTRAL_SIGNATURE) && nameMatches(at + 46)) {
      view.setUint32(at + 24, size, true);
    }
  }

  return bytes;
}
