import { deflateRawSync } from "node:zlib";
import { excel, pdf, word } from "../src/file-validation";

export function officeFixture(parts: Record<string, string | Buffer>) {
  const contents = {
    "[Content_Types].xml": "<Types/>",
    "_rels/.rels": "<Relationships/>",
    ...parts,
  };
  const local: Buffer[] = [];
  const index: Buffer[] = [];
  let offset = 0;
  for (const [path, content] of Object.entries(contents)) {
    const name = Buffer.from(path);
    const bytes = typeof content === "string" ? Buffer.from(content) : content;
    const encoded = deflateRawSync(bytes);
    const crc = Bun.hash.crc32(bytes);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(encoded.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(name.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    header.copy(entry, 6, 4, 6);
    header.copy(entry, 8, 6, 28);
    entry.writeUInt32LE(offset, 42);
    local.push(header, name, encoded);
    index.push(entry, name);
    offset += header.length + name.length + encoded.length;
  }
  const directory = Buffer.concat(index);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(index.length / 2, 8);
  end.writeUInt16LE(index.length / 2, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

export function wordFixture(value = "Quarterly example", utf16 = false) {
  const content =
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    `<w:body><w:p><w:r><w:t>${value}</w:t></w:r></w:p></w:body></w:document>`;
  return officeFixture({
    "word/document.xml": utf16 ? Buffer.from("\uFEFF" + content, "utf16le") : content,
  });
}

function excelFixture() {
  const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const relationships = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const text = `<sst ${main}><si><t>Quarterly example_x000D__x005F_x0041_</t><rPh><t>guide</t></rPh></si></sst>`;
  return officeFixture({
    "xl/workbook.xml": `<workbook ${main} xmlns:r="${relationships}"><sheets><sheet name="Example" r:id="r1"/></sheets></workbook>`,
    "xl/_rels/workbook.xml.rels":
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      `<Relationship Id="r1" Type="${relationships}/worksheet" Target="worksheets/sheet1.xml"/>` +
      `<Relationship Id="r2" Type="${relationships}/sharedStrings" Target="strings.xml"/></Relationships>`,
    "xl/strings.xml": Buffer.from("\uFEFF" + text, "utf16le").swap16(),
    "xl/worksheets/sheet1.xml":
      `<worksheet ${main}><sheetData><row><c t="s"><v>0</v></c>` +
      "<c/><c><f>1+2</f><v>3</v></c></row></sheetData></worksheet>",
  });
}

function pdfFixture(content: string) {
  let body = "%PDF-1.4\n";
  const offsets = [0];
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  for (const object of objects) {
    offsets.push(body.length);
    body += `${offsets.length - 1} 0 obj\n${object}\nendobj\n`;
  }
  const xref = body.length;
  body += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

export const documentFixtures = [
  { contentType: word, name: "example.docx", bytes: wordFixture(), expected: "Quarterly example" },
  {
    contentType: excel,
    name: "example.xlsx",
    bytes: excelFixture(),
    expected: "A1: Quarterly example\r_x0041_\tC1: 3",
  },
  {
    contentType: pdf,
    name: "example.pdf",
    bytes: pdfFixture("BT /F1 12 Tf 25 25 Td (Quarterly example) Tj ET"),
    expected: "Quarterly example",
  },
];
