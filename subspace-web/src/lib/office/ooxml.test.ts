import { describe, expect, it } from "vitest";

import {
  attributeByName,
  decodeOoxmlEscapes,
  elementsByName,
  isOn,
  parseXml,
  readRelationships,
  relationshipsPath,
  resolvePart,
  stringItemText,
} from "./ooxml.ts";

const MAIN =
  'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';

/** The one element with this local name. */
function onlyElement(document: Document, localName: string): Element {
  const [element, ...others] = elementsByName(document, localName);

  if (element === undefined || others.length > 0) {
    throw new Error(`Expected one ${localName}.`);
  }

  return element;
}

function failure(read: () => unknown): unknown {
  try {
    read();
  } catch (error) {
    return error;
  }

  throw new Error("Expected the parse to fail.");
}

describe("parseXml", () => {
  it("parses a part", () => {
    expect(parseXml(`<sst ${MAIN}><si/></sst>`).documentElement.localName).toBe(
      "sst",
    );
  });

  it.each([
    ["a DTD", '<!DOCTYPE x [<!ENTITY a "aaaa">]><x>&a;</x>'],
    ["an entity declaration alone", '<!ENTITY a "a"><x/>'],
    ["XML that does not parse", "<x><y></x>"],
  ])("refuses %s as unreadable", (_label, text) => {
    expect(failure(() => parseXml(text))).toStrictEqual(
      expect.objectContaining({ reason: "unreadable" }),
    );
  });
});

describe("elements and attributes", () => {
  const document = parseXml(
    `<x:workbook xmlns:x="urn:example:main" xmlns:r="urn:example:rel"><x:sheet r:id="rId7" id="plain"/></x:workbook>`,
  );

  it("finds elements by local name in any namespace", () => {
    expect(elementsByName(document, "sheet")).toHaveLength(1);
  });

  it("reads an attribute by local name only when it has a namespace", () => {
    expect(attributeByName(onlyElement(document, "sheet"), "id")).toBe("rId7");
  });
});

describe("isOn", () => {
  it.each([
    ["1", false, true],
    ["true", false, true],
    ["TRUE", false, true],
    ["0", true, false],
    ["false", true, false],
    [null, false, false],
    [null, true, true],
  ])("reads %j (fallback %s) as %s", (value, fallback, on) => {
    expect(isOn(value, fallback)).toBe(on);
  });
});

describe("package paths", () => {
  it.each([
    ["xl/workbook.xml", "worksheets/sheet1.xml", "xl/worksheets/sheet1.xml"],
    ["xl/workbook.xml", "/xl/styles.xml", "xl/styles.xml"],
    ["xl/worksheets/sheet1.xml", "../media/image1.gif", "xl/media/image1.gif"],
    ["xl/workbook.xml", "./sharedStrings.xml", "xl/sharedStrings.xml"],
    ["", "xl/workbook.xml", "xl/workbook.xml"],
  ])("resolves %s → %s as %s", (base, target, path) => {
    expect(resolvePart(base, target)).toBe(path);
  });

  it.each([
    ["xl/workbook.xml", "xl/_rels/workbook.xml.rels"],
    ["", "_rels/.rels"],
    ["word/document.xml", "word/_rels/document.xml.rels"],
  ])("finds the relationships of %j at %s", (part, path) => {
    expect(relationshipsPath(part)).toBe(path);
  });

  it("reads relationships, marking external ones", () => {
    const relationships = readRelationships(
      parseXml(
        '<Relationships xmlns="urn:example:rels"><Relationship Id="rId1" Type="urn:example/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="urn:example/hyperlink" Target="https://example.com/" TargetMode="External"/></Relationships>',
      ),
    );

    expect(relationships).toStrictEqual([
      {
        id: "rId1",
        type: "urn:example/worksheet",
        target: "worksheets/sheet1.xml",
        external: false,
      },
      {
        id: "rId2",
        type: "urn:example/hyperlink",
        target: "https://example.com/",
        external: true,
      },
    ]);
  });
});

describe("text", () => {
  it.each([
    ["Line_x000A_break", "Line\nbreak"],
    ["Tab_x0009_", "Tab\t"],
    ["_x005F_x0041_", "_x0041_"],
    ["no_escape_here", "no_escape_here"],
  ])("decodes %j as %j", (text, decoded) => {
    expect(decodeOoxmlEscapes(text)).toBe(decoded);
  });

  it.each([
    ["plain text", "<t>Hello</t>", "Hello"],
    [
      "rich text runs",
      '<r><t>Bold</t></r><r><rPr/><t xml:space="preserve"> and plain</t></r>',
      "Bold and plain",
    ],
    [
      "text without its phonetic guide",
      "<t>Kanji</t><rPh><t>guide</t></rPh>",
      "Kanji",
    ],
    ["an escaped character", "<t>A_x000D_B</t>", "A\rB"],
  ])("reads %s from a string item", (_label, body, text) => {
    const item = onlyElement(parseXml(`<si ${MAIN}>${body}</si>`), "si");

    expect(stringItemText(item)).toBe(text);
  });
});
