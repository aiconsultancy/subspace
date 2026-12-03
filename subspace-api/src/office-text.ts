import { posix } from "node:path";
import { inflateRawSync } from "node:zlib";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { word, zipEntries } from "./file-validation";

const maximumPartBytes = 8 * 1024 * 1024;
const maximumOfficeBytes = 24 * 1024 * 1024;
export const maximumTextCharacters = 256 * 1024;

const utf8 = new TextDecoder("utf-8", { fatal: true });
const utf16le = new TextDecoder("utf-16le", { fatal: true });
const utf16be = new TextDecoder("utf-16be", { fatal: true });

function decodeXml(part: Uint8Array) {
  const first = part[0];
  const second = part[1];
  if ((first === 0xff && second === 0xfe) || (first === 0x3c && second === 0))
    return utf16le.decode(part);
  if ((first === 0xfe && second === 0xff) || (first === 0 && second === 0x3c))
    return utf16be.decode(part);
  return utf8.decode(part);
}

function readParts(bytes: Buffer) {
  const entries = zipEntries(bytes);
  if (!entries) throw new Error("Invalid Office package.");
  let remaining = maximumOfficeBytes;
  return (name: string) => {
    const entry = entries.get(name);
    if (!entry || entry.size > maximumPartBytes || entry.size > remaining)
      throw new Error("An Office part is missing or exceeds the extraction limit.");
    remaining -= entry.size;
    const compressed = bytes.subarray(entry.offset, entry.offset + entry.compressed);
    const part =
      entry.method === 0
        ? compressed
        : inflateRawSync(compressed, { maxOutputLength: Math.max(1, entry.size) });
    if (part.length !== entry.size || Bun.hash.crc32(part) !== entry.crc)
      throw new Error("An Office part failed its integrity check.");
    return decodeXml(part);
  };
}

type XmlReader = ReturnType<typeof readParts>;
type TextEvents = {
  open?: (tag: SaxesTagNS, parents: readonly SaxesTagNS[]) => void;
  text?: (text: string, stack: readonly SaxesTagNS[]) => void;
  close?: (tag: SaxesTagNS) => void;
};

function parse(xml: string, events: TextEvents) {
  const parser = new SaxesParser({ xmlns: true });
  const stack: SaxesTagNS[] = [];
  parser.on("doctype", () => {
    throw new Error("Office XML cannot contain a document type.");
  });
  parser.on("opentag", (tag) => {
    if (stack.length >= 96) throw new Error("Office XML exceeds the nesting limit.");
    events.open?.(tag, stack);
    stack.push(tag);
  });
  const text = (value: string) => events.text?.(value, stack);
  parser.on("text", text);
  parser.on("cdata", text);
  parser.on("closetag", (tag) => {
    stack.pop();
    events.close?.(tag);
  });
  parser.write(xml).close();
}

function attribute(tag: SaxesTagNS, name: string) {
  return tag.attributes[name]?.value;
}

function relationshipTarget(value: string) {
  const target = decodeURIComponent(value);
  const resolved = posix.normalize(target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  if (!resolved.startsWith("xl/") || resolved.includes("\0") || /[\\:#?]/u.test(resolved))
    throw new Error("Invalid workbook relationship target.");
  return resolved;
}

function spreadsheetText(value: string) {
  return value.replace(/_x([0-9a-f]{4})_/giu, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

function columnName(index: number) {
  let name = "";
  for (; index > 0; index = Math.floor((index - 1) / 26))
    name = String.fromCharCode(65 + ((index - 1) % 26)) + name;
  return name;
}

function wordText(read: XmlReader, add: (value: string) => void) {
  parse(read("word/document.xml"), {
    open(tag, parents) {
      if (parents.at(-1)?.local !== "r") return;
      if (tag.local === "tab") add("\t");
      if (tag.local === "br" || tag.local === "cr") add("\n");
    },
    text(value, stack) {
      if (
        stack.at(-1)?.local === "t" &&
        stack.at(-2)?.local === "r" &&
        !stack.some((tag) => tag.local === "Fallback")
      )
        add(value);
    },
    close(tag) {
      if (tag.local === "p") add("\n");
    },
  });
}

function workbookText(read: XmlReader, add: (value: string) => void) {
  const sheets: { name: string; relationship: string }[] = [];
  parse(read("xl/workbook.xml"), {
    open(tag) {
      if (tag.local !== "sheet") return;
      const relationship = Object.values(tag.attributes).find(
        ({ local, uri }) => local === "id" && uri.endsWith("/relationships"),
      )?.value;
      if (relationship) sheets.push({ relationship, name: attribute(tag, "name") ?? "Sheet" });
    },
  });
  const worksheets = new Map<string, string>();
  const strings: string[] = [];
  let sharedStringsPart: string | undefined;
  parse(read("xl/_rels/workbook.xml.rels"), {
    open(tag) {
      if (tag.local !== "Relationship" || attribute(tag, "TargetMode") === "External") return;
      const id = attribute(tag, "Id");
      const target = attribute(tag, "Target");
      const type = attribute(tag, "Type");
      if (!id || !target) return;
      if (type?.endsWith("/worksheet")) worksheets.set(id, relationshipTarget(target));
      if (type?.endsWith("/sharedStrings")) sharedStringsPart = relationshipTarget(target);
    },
  });
  if (sharedStringsPart) {
    let value = "";
    let run = "";
    parse(read(sharedStringsPart), {
      open(tag) {
        if (tag.local === "si") value = "";
        if (tag.local === "t") run = "";
      },
      text(text, stack) {
        if (stack.at(-1)?.local === "t" && !stack.some(({ local }) => local === "rPh")) run += text;
      },
      close(tag) {
        if (tag.local === "t") value += spreadsheetText(run);
        if (tag.local !== "si") return;
        if (strings.length === 100_000) throw new Error("Workbook has too many shared strings.");
        strings.push(value);
      },
    });
  }
  for (const sheet of sheets) {
    const part = worksheets.get(sheet.relationship);
    if (!part) continue;
    add(`[Sheet: ${sheet.name}]\n`);
    let cell: { address: string; inline: boolean; shared: boolean; value: string } | undefined;
    let row = 0;
    let column = 0;
    let run = "";
    parse(read(part), {
      open(tag, parents) {
        if (tag.local === "row" && parents.at(-1)?.local === "sheetData") {
          row = Number(attribute(tag, "r")) || row + 1;
          column = 0;
        }
        if (tag.local === "t") run = "";
        if (tag.local !== "c" || parents.at(-1)?.local !== "row") return;
        const type = attribute(tag, "t");
        const address = attribute(tag, "r");
        const explicitColumn = address?.match(/^[A-Z]{1,3}(?=[0-9]+$)/u)?.[0];
        column = explicitColumn
          ? [...explicitColumn].reduce((index, letter) => index * 26 + letter.charCodeAt(0) - 64, 0)
          : column + 1;
        cell = {
          address: address || `${columnName(column)}${row}`,
          inline: type === "inlineStr",
          shared: type === "s",
          value: "",
        };
      },
      text(value, stack) {
        if (!cell) return;
        if (
          cell.inline &&
          stack.at(-1)?.local === "t" &&
          !stack.some(({ local }) => local === "rPh")
        )
          run += value;
        if (!cell.inline && stack.at(-1)?.local === "v") cell.value += value;
      },
      close(tag) {
        if (tag.local === "t" && cell?.inline) cell.value += spreadsheetText(run);
        if (tag.local === "c" && cell) {
          const value = cell.shared
            ? strings[Number.parseInt(cell.value, 10)]
            : cell.inline
              ? cell.value
              : spreadsheetText(cell.value);
          if (value) add(`${cell.address}: ${value}\t`);
          cell = undefined;
        }
        if (tag.local === "row") add("\n");
      },
    });
  }
}

const projectionFilled = Symbol("Office text projection is full");

export function extractOffice(mimeType: string, bytes: Buffer) {
  const read = readParts(bytes);
  let text = "";
  let truncated = false;
  const add = (value: string) => {
    const remaining = maximumTextCharacters - text.length;
    if (value.length <= remaining) {
      text += value;
      return;
    }
    const end = /[\uD800-\uDBFF]/u.test(value.charAt(remaining - 1)) ? remaining - 1 : remaining;
    text += value.slice(0, end);
    throw projectionFilled;
  };
  try {
    (mimeType === word ? wordText : workbookText)(read, add);
  } catch (error) {
    if (error !== projectionFilled) throw error;
    truncated = true;
  }
  return { text, truncated };
}
