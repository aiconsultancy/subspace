/**
 * Files attached to the sample issues, one of each kind the viewer shows.
 * Their bytes are built here, so no binary fixtures are committed.
 */
import { buildDocument, buildWorkbook } from "@/test/office-fixtures.ts";

export interface FileSeed {
  readonly id: string;
  /** The issue it is attached to, or null for a file only a comment carries. */
  readonly issue: string | null;
  readonly kind: "file" | "image";
  readonly fileName: string;
  readonly contentType: string;
  readonly bytes: () => Uint8Array | Promise<Uint8Array>;
}

const encoder = new TextEncoder();

function text(value: string) {
  return () => encoder.encode(value);
}

/** The colour of a pixel in the sample screenshot, as blue, green, red. */
function pixel(x: number, y: number): readonly [number, number, number] {
  if (y >= 26) return [64, 64, 64];

  if (y < 10 && x >= 6 && x < 22) return [200, 120, 40];

  if (y < 10 && x >= 26 && x < 42) return [60, 160, 60];

  return [245, 245, 245];
}

/**
 * A 48 × 32 bitmap: a dark title bar and two coloured blocks. Rows run from
 * the bottom up, as the format stores them; 48 pixels of 3 bytes need no
 * row padding.
 */
function bitmap() {
  const width = 48;
  const height = 32;
  const headerSize = 54;
  const imageSize = width * height * 3;
  const bytes = new Uint8Array(headerSize + imageSize);
  const view = new DataView(bytes.buffer);

  bytes.set([66, 77]);
  view.setUint32(2, bytes.length, true);
  view.setUint32(10, headerSize, true);
  view.setUint32(14, 40, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true);
  view.setUint16(26, 1, true);
  view.setUint16(28, 24, true);
  view.setUint32(34, imageSize, true);

  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      bytes.set(pixel(x, y), headerSize + (y * width + x) * 3);

  return () => bytes;
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 120" width="240" height="120"><rect width="240" height="120" fill="white"/><rect x="16" y="40" width="64" height="40" rx="6" fill="none" stroke="black"/><text x="48" y="64" font-size="12" text-anchor="middle">API</text><path d="M80 60h80" stroke="black"/><rect x="160" y="40" width="64" height="40" rx="6" fill="none" stroke="black"/><text x="192" y="64" font-size="12" text-anchor="middle">Web</text></svg>`;

function pdf() {
  const content = "BT /F1 18 Tf 72 720 Td (Update stream runbook) Tj ET";

  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [];

  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const xref = body.length;

  const entries = offsets
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");

  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${entries}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return text(body);
}

function row(number: number, cells: readonly string[]) {
  return `<row r="${number}">${cells.join("")}</row>`;
}

function shared(ref: string, index: number) {
  return `<c r="${ref}" t="s"><v>${index}</v></c>`;
}

function numberCell(ref: string, number: number) {
  return `<c r="${ref}"><v>${number}</v></c>`;
}

function workbook() {
  const rows = [
    row(1, [shared("A1", 0), shared("B1", 1), shared("C1", 2)]),
    row(2, [shared("A2", 3), numberCell("B2", 120), numberCell("C2", 180)]),
    row(3, [shared("A3", 4), numberCell("B3", 640), numberCell("C3", 900)]),
  ].join("");

  return async () =>
    buildWorkbook({
      sheets: [
        {
          name: "Capacity",
          xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
        },
      ],
      strings: [
        "<t>Measure</t>",
        "<t>Today</t>",
        "<t>Next quarter</t>",
        "<t>Open streams</t>",
        "<t>Events a minute</t>",
      ],
    });
}

function paragraph(words: string) {
  return `<w:p><w:r><w:t>${words}</w:t></w:r></w:p>`;
}

function document() {
  return async () =>
    buildDocument(
      [
        paragraph("Handover: the update stream"),
        paragraph("The stream runs beside the API and needs no extra service."),
        paragraph("Restart the API to close every open stream."),
      ].join(""),
    );
}

function fileId(n: number) {
  return `00000000-0000-4000-8000-0000000007${String(n).padStart(2, "0")}`;
}

export const fileSeeds: readonly FileSeed[] = [
  {
    id: fileId(1),
    issue: "PLAT-31",
    kind: "image",
    fileName: "stream-in-the-rail.bmp",
    contentType: "image/bmp",
    bytes: bitmap(),
  },
  {
    id: fileId(2),
    issue: "PLAT-31",
    kind: "file",
    fileName: "stream-architecture.svg",
    contentType: "image/svg+xml",
    bytes: text(svg),
  },
  {
    id: fileId(3),
    issue: "PLAT-31",
    kind: "file",
    fileName: "stream-runbook.pdf",
    contentType: "application/pdf",
    bytes: pdf(),
  },
  {
    id: fileId(4),
    issue: "PLAT-31",
    kind: "file",
    fileName: "stream-runbook.txt",
    contentType: "text/plain",
    bytes: text(
      "Open the stream with a bearer token.\nWatch at most 64 projects.\n",
    ),
  },
  {
    id: fileId(5),
    issue: "PLAT-31",
    kind: "file",
    fileName: "release-notes.md",
    contentType: "text/markdown",
    bytes: text(
      "# Release notes\n\n- Pages refresh on their own.\n- Lists keep their place while they refresh.\n\nSee PLAT-31.\n",
    ),
  },
  {
    id: fileId(6),
    issue: "PLAT-31",
    kind: "file",
    fileName: "capacity-plan.xlsx",
    contentType:
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    bytes: workbook(),
  },
  {
    id: fileId(7),
    issue: "PLAT-31",
    kind: "file",
    fileName: "stream-handover.docx",
    contentType:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    bytes: document(),
  },
];

const built = new Map<string, Promise<Uint8Array>>();

/** A file's bytes, built once. */
export async function fileBytes(seed: FileSeed) {
  let bytes = built.get(seed.id);

  if (!bytes) {
    bytes = Promise.resolve(seed.bytes());
    built.set(seed.id, bytes);
  }

  return bytes;
}
