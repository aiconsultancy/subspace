/* oxlint-disable eslint/no-bitwise -- CRC-32 and Adler-32 are bit arithmetic. */
/**
 * The mock's sample file contents, generated at run time so no binary
 * fixtures are committed: a PNG, an SVG, a PDF, text, a long log,
 * Markdown, and small Word and Excel packages built with JSZip.
 */
import { buildDocument, buildWorkbook } from "@/test/office-fixtures.ts";

const encoder = new TextEncoder();

const CRC_TABLE = Array.from({ length: 256 }, (_, index) => {
  let value = index;

  for (let bit = 0; bit < 8; bit++)
    value = (value & 1) === 1 ? 0xed_b8_83_20 ^ (value >>> 1) : value >>> 1;

  return value >>> 0;
});

function crc32(bytes: Uint8Array) {
  let crc = 0xff_ff_ff_ff;

  for (const byte of bytes)
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);

  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

function adler32(bytes: Uint8Array) {
  let low = 1;
  let high = 0;

  for (const byte of bytes) {
    low = (low + byte) % 65_521;
    high = (high + low) % 65_521;
  }

  return ((high << 16) | low) >>> 0;
}

function concat(parts: readonly Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;

  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }

  return out;
}

function uint32(value: number) {
  const bytes = new Uint8Array(4);

  new DataView(bytes.buffer).setUint32(0, value);

  return bytes;
}

function pngChunk(type: string, data: Uint8Array) {
  const typed = concat([encoder.encode(type), data]);

  return concat([uint32(data.length), typed, uint32(crc32(typed))]);
}

/** A zlib stream of stored (uncompressed) blocks. */
function zlibStored(data: Uint8Array) {
  const blocks: Uint8Array[] = [new Uint8Array([0x78, 0x01])];

  for (let at = 0; at < data.length || at === 0; at += 65_535) {
    const block = data.subarray(at, at + 65_535);
    const last = at + 65_535 >= data.length ? 1 : 0;
    const header = new Uint8Array(5);
    const view = new DataView(header.buffer);

    header[0] = last;
    view.setUint16(1, block.length, true);
    view.setUint16(3, 0xff_ff - block.length, true);
    blocks.push(header, block);

    if (data.length === 0) break;
  }

  blocks.push(uint32(adler32(data)));

  return concat(blocks);
}

/** An RGB PNG of `width` × `height` whose pixels `paint` gives. */
export function pngBytes(
  width: number,
  height: number,
  paint: (x: number, y: number) => readonly [number, number, number],
) {
  const rows = new Uint8Array(height * (width * 3 + 1));

  for (let y = 0; y < height; y++) {
    const start = y * (width * 3 + 1);

    for (let x = 0; x < width; x++) {
      const [red, green, blue] = paint(x, y);
      const at = start + 1 + x * 3;

      rows[at] = red;
      rows[at + 1] = green;
      rows[at + 2] = blue;
    }
  }

  const header = concat([
    uint32(width),
    uint32(height),
    new Uint8Array([8, 2, 0, 0, 0]),
  ]);

  return concat([
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", header),
    pngChunk("IDAT", zlibStored(rows)),
    pngChunk("IEND", new Uint8Array()),
  ]);
}

/** A soft diagonal gradient with a grid, so zoom is easy to see. */
export function samplePng() {
  return pngBytes(480, 300, (x, y) =>
    x % 40 === 0 || y % 40 === 0
      ? [214, 222, 235]
      : [
          Math.round(70 + (x / 480) * 120),
          Math.round(110 + (y / 300) * 90),
          200,
        ],
  );
}

export function sampleSvg() {
  return encoder.encode(
    [
      '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="200" viewBox="0 0 360 200">',
      '<rect width="360" height="200" rx="16" fill="#eef2f8"/>',
      '<rect x="24" y="64" width="120" height="72" rx="10" fill="#3f6fd8"/>',
      '<rect x="216" y="64" width="120" height="72" rx="10" fill="#2f9e74"/>',
      '<path d="M144 100h72" stroke="#55627a" stroke-width="4" marker-end="url(#a)"/>',
      '<defs><marker id="a" markerWidth="8" markerHeight="8" refX="6" refY="4" orient="auto"><path d="M0 0l8 4-8 4z" fill="#55627a"/></marker></defs>',
      '<text x="84" y="106" fill="#ffffff" font-family="sans-serif" font-size="16" text-anchor="middle">Client</text>',
      '<text x="276" y="106" fill="#ffffff" font-family="sans-serif" font-size="16" text-anchor="middle">API</text>',
      "</svg>",
    ].join(""),
  );
}

function pdfEscape(text: string) {
  return text.replaceAll(/[()\\]/gu, (character) => `\\${character}`);
}

/** A one-page PDF with the given lines, its cross-reference table computed. */
export function pdfBytes(lines: readonly string[]) {
  const stream = [
    "BT /F1 14 Tf 72 740 Td 18 TL",
    ...lines.map((line) => `(${pdfEscape(line)}) '`),
    "ET",
  ].join("\n");

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${encoder.encode(stream).length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];

  for (const [index, object] of objects.entries()) {
    offsets.push(encoder.encode(body).length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const xref = encoder.encode(body).length;

  const table = offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");

  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return encoder.encode(body);
}

export function samplePdf() {
  return pdfBytes([
    "Quarterly service review",
    "",
    "Availability: 99.95% against a 99.9% target.",
    "Median API latency: 84 ms.",
    "Open incidents: none.",
  ]);
}

export function sampleText() {
  return encoder.encode(
    [
      "Deployment notes",
      "================",
      "",
      "1. Drain the worker pool.",
      "2. Apply the migrations: pnpm migrate --to latest",
      "3. Roll the API, one zone at a time.",
      "4. Watch the error rate for ten minutes.",
      "",
      "Roll back with the previous image tag if the error rate doubles.",
      "",
    ].join("\n"),
  );
}

/** A build log past the viewer's 512 KB text limit. */
export function sampleLog() {
  const lines: string[] = [];

  for (let line = 1; line <= 9000; line++) {
    const second = String(line % 60).padStart(2, "0");

    lines.push(
      `2026-12-03T10:${String(Math.floor(line / 60) % 60).padStart(2, "0")}:${second}Z info  step ${String(line).padStart(5, "0")}: compiled module ${line % 97} in ${(line % 13) + 2} ms`,
    );
  }

  return encoder.encode(`${lines.join("\n")}\n`);
}

export function sampleMarkdown() {
  return encoder.encode(
    [
      "# Release plan",
      "",
      "The release follows **PLAT-1** and the choice recorded in D-00001-PLAT.",
      "",
      "## Steps",
      "",
      "1. Freeze the branch.",
      "2. Run the full checks.",
      "3. Ship to the canary ring, then everyone.",
      "",
      "| Ring | Share | Wait |",
      "| --- | ---: | --- |",
      "| Canary | 5% | 1 day |",
      "| Everyone | 100% | — |",
      "",
      "```sh",
      "pnpm check && pnpm build",
      "```",
      "",
      "> Roll back if the error rate doubles.",
      "",
    ].join("\n"),
  );
}

const WORD_CONTENT_TYPES =
  '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';

function wordRun(text: string, bold = false) {
  return `<w:r>${bold ? "<w:rPr><w:b/></w:rPr>" : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`;
}

function wordParagraph(runs: string, size?: number) {
  const properties =
    size === undefined
      ? ""
      : `<w:pPr><w:rPr><w:sz w:val="${size}"/></w:rPr></w:pPr>`;

  return `<w:p>${properties}${runs}</w:p>`;
}

function wordCell(text: string, bold = false) {
  return `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${wordParagraph(wordRun(text, bold))}</w:tc>`;
}

/** A short Word document: a title, paragraphs with bold text and a table. */
export async function sampleDocx() {
  const rows = [
    ["Milestone", "Owner", "Due"],
    ["Design review", "Platform", "9 December"],
    ["Beta", "Mobile", "16 December"],
  ]
    .map(
      (cells, row) =>
        `<w:tr>${cells.map((cell) => wordCell(cell, row === 0)).join("")}</w:tr>`,
    )
    .join("");

  const body = [
    wordParagraph(
      `<w:r><w:rPr><w:b/><w:sz w:val="36"/></w:rPr><w:t>Project brief</w:t></w:r>`,
    ),
    wordParagraph(
      `${wordRun("This brief sets out the goals for the next release. ")}${wordRun("Scope is fixed", true)}${wordRun(" once the design review signs it off.")}`,
    ),
    wordParagraph(wordRun("The milestones are:")),
    `<w:tbl><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/></w:tblBorders></w:tblPr>${rows}</w:tbl>`,
    wordParagraph(wordRun("Questions go to the project channel.")),
    // An A4 page with 2.5 cm margins, so the preview draws a page as Word does.
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1417" w:right="1417" w:bottom="1417" w:left="1417" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>',
  ].join("");

  return buildDocument(body, { "[Content_Types].xml": WORD_CONTENT_TYPES });
}

const STYLES = `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="&quot;£&quot;#,##0.00"/></numFmts><fonts count="2"><font><sz val="11"/></font><font><b/><sz val="11"/></font></fonts><fills count="1"><fill><patternFill patternType="none"/></fill></fills><borders count="1"><border/></borders><cellXfs count="5"><xf numFmtId="0" fontId="0"/><xf numFmtId="0" fontId="1" applyFont="1"/><xf numFmtId="164" fontId="0" applyNumberFormat="1"/><xf numFmtId="14" fontId="0" applyNumberFormat="1"/><xf numFmtId="9" fontId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;

const SHEET_NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";

function sheet(rows: string) {
  return `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="${SHEET_NS}"><sheetData>${rows}</sheetData></worksheet>`;
}

function textCell(cell: string, index: number, style = 0) {
  return `<c r="${cell}" t="s"${style === 0 ? "" : ` s="${style}"`}><v>${index}</v></c>`;
}

function numberCell(cell: string, value: number, style = 0) {
  return `<c r="${cell}"${style === 0 ? "" : ` s="${style}"`}><v>${value}</v></c>`;
}

/**
 * A workbook with a budget sheet (bold headers, money, dates and
 * percentages), a short second sheet and a hidden one the viewer skips.
 */
export async function sampleXlsx() {
  const strings = [
    "Item",
    "Cost",
    "Due",
    "Share",
    "Hosting",
    "Licences",
    "Support",
    "Week",
    "Done",
    "Secret",
  ];

  const budget = sheet(
    [
      `<row r="1">${textCell("A1", 0, 1)}${textCell("B1", 1, 1)}${textCell("C1", 2, 1)}${textCell("D1", 3, 1)}</row>`,
      `<row r="2">${textCell("A2", 4)}${numberCell("B2", 1250.5, 2)}${numberCell("C2", 46_388, 3)}${numberCell("D2", 0.42, 4)}</row>`,
      `<row r="3">${textCell("A3", 5)}${numberCell("B3", 980, 2)}${numberCell("C3", 46_402, 3)}${numberCell("D3", 0.33, 4)}</row>`,
      `<row r="4">${textCell("A4", 6)}${numberCell("B4", 720.25, 2)}${numberCell("C4", 46_419, 3)}${numberCell("D4", 0.25, 4)}</row>`,
      `<row r="5"><c r="A5" t="str"><v>Total</v></c><c r="B5" s="2"><f>SUM(B2:B4)</f><v>2950.75</v></c></row>`,
    ].join(""),
  );

  const progress = sheet(
    [
      `<row r="1">${textCell("A1", 7, 1)}${textCell("B1", 8, 1)}</row>`,
      ...[1, 2, 3, 4].map(
        (week) =>
          `<row r="${week + 1}">${numberCell(`A${week + 1}`, week)}${numberCell(`B${week + 1}`, week * 0.25, 4)}</row>`,
      ),
    ].join(""),
  );

  return buildWorkbook({
    sheets: [
      { name: "Budget", xml: budget },
      { name: "Progress", xml: progress },
      {
        name: "Notes",
        xml: sheet(`<row r="1">${textCell("A1", 9)}</row>`),
        state: "hidden",
      },
    ],
    strings: strings.map((value) => `<t>${value}</t>`),
    styles: STYLES,
  });
}

/** Bytes that claim to be a Word file but are not a zip package. */
export function corruptDocx() {
  return encoder.encode("This file was cut short while uploading.\n");
}
