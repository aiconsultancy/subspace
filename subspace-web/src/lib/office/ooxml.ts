import { unreadable } from "./errors.ts";

/**
 * Small helpers for OOXML package parts, read with the browser's own XML
 * parser. Writers differ in namespace prefixes, so elements are found by
 * local name in any namespace.
 */

/**
 * Parses a package part. A part with a DTD is refused: OOXML has none, and
 * entity declarations could expand without bound.
 */
export function parseXml(text: string): Document {
  if (/<!DOCTYPE|<!ENTITY/iu.test(text))
    throw unreadable("The file holds a DTD.");

  const document = new DOMParser().parseFromString(text, "application/xml");

  if (document.querySelector("parsererror") !== null) {
    throw unreadable("The file is not valid XML.");
  }

  return document;
}

/** Every element with this local name, in any namespace, in document order. */
export function elementsByName(
  node: Document | Element,
  localName: string,
): Element[] {
  return Array.from(node.getElementsByTagNameNS("*", localName));
}

/** An element's direct children with this local name. */
export function childElements(element: Element, localName: string): Element[] {
  return Array.from(element.children).filter(
    (child) => child.localName === localName,
  );
}

/** An element's first direct child with this local name, or `null`. */
export function firstChild(
  element: Element,
  localName: string,
): Element | null {
  return childElements(element, localName)[0] ?? null;
}

/** An attribute by local name in any namespace, such as `r:id`. */
export function attributeByName(
  element: Element,
  localName: string,
): string | null {
  for (const attribute of Array.from(element.attributes)) {
    if (attribute.localName === localName && attribute.namespaceURI !== null) {
      return attribute.value;
    }
  }

  return null;
}

/** True for an OOXML boolean attribute that is on (`1` or `true`; missing counts as `fallback`). */
export function isOn(value: string | null, fallback = false): boolean {
  if (value === null) return fallback;

  return value === "1" || value.toLowerCase() === "true";
}

/**
 * A relationship target as a package path, relative to the part that names
 * it: `worksheets/sheet1.xml` from `xl/workbook.xml` is
 * `xl/worksheets/sheet1.xml`; a leading `/` is from the package root.
 */
export function resolvePart(base: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);

  const parts = base.split("/").slice(0, -1);

  for (const piece of target.split("/")) {
    if (piece === "..") parts.pop();
    else if (piece !== "" && piece !== ".") parts.push(piece);
  }

  return parts.join("/");
}

/** OOXML writes characters XML cannot hold as `_xHHHH_`. */
export function decodeOoxmlEscapes(text: string): string {
  return text.replaceAll(/_x([0-9a-f]{4})_/giu, (_match, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)),
  );
}

/**
 * The text of a string item (`<si>`, `<is>`): its plain `<t>`, or its rich
 * text runs' `<t>`, without phonetic guides.
 */
export function stringItemText(element: Element): string {
  const pieces: string[] = [];

  for (const child of Array.from(element.children)) {
    if (child.localName === "t") pieces.push(child.textContent);
    else if (child.localName === "r")
      pieces.push(firstChild(child, "t")?.textContent ?? "");
  }

  return decodeOoxmlEscapes(pieces.join(""));
}

/** One relationship from a `.rels` part. */
export interface Relationship {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  readonly external: boolean;
}

/** The path of the relationships part for a part: `xl/workbook.xml` → `xl/_rels/workbook.xml.rels`. */
export function relationshipsPath(partPath: string): string {
  const slash = partPath.lastIndexOf("/");

  return `${partPath.slice(0, slash + 1)}_rels/${partPath.slice(slash + 1)}.rels`;
}

/** Reads the relationships of a parsed `.rels` part. */
export function readRelationships(document: Document): Relationship[] {
  return elementsByName(document, "Relationship").map((element) => ({
    id: element.getAttribute("Id") ?? "",
    type: element.getAttribute("Type") ?? "",
    target: element.getAttribute("Target") ?? "",
    external: element.getAttribute("TargetMode") === "External",
  }));
}
