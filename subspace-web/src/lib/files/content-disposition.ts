import { bareFileName } from "./download-name.ts";

/**
 * Reads a `Content-Disposition` header (RFC 6266), with the extended
 * `filename*` parameter of RFC 8187 (formerly RFC 5987).
 *
 * The API sends only `attachment; filename*=UTF-8''<percent-encoded name>`;
 * other servers send a plain `filename`, quoted or not, or both. The parser
 * reads parameters in order, quotes and all, so a `;` or `filename*=` inside
 * a quoted name stays part of that name. `filename*` wins over `filename`
 * when it decodes. The name is cut to its last path part and loses control
 * and bidirectional control characters.
 */

export interface ContentDisposition {
  /** `attachment`, `inline` or another type, in lower case; `null` when there is none. */
  readonly type: string | null;
  /** The bare, cleaned file name, or `null` when the header gives none that is usable. */
  readonly fileName: string | null;
}

/** Reads one parameter value at `start`: a quoted string with `\` escapes, or text up to `;`. */
function readValue(
  header: string,
  start: number,
): { value: string; end: number } {
  if (header[start] !== '"') {
    const stop = header.indexOf(";", start);
    const end = stop === -1 ? header.length : stop;

    return { value: header.slice(start, end).trim(), end };
  }

  let value = "";
  let index = start + 1;

  while (index < header.length) {
    const character = header[index] ?? "";

    if (character === '"') return { value, end: index + 1 };

    if (character === "\\" && index + 1 < header.length) {
      value += header[index + 1] ?? "";
      index += 2;
    } else {
      value += character;
      index += 1;
    }
  }

  // An unclosed quote takes the rest of the header.
  return { value, end: header.length };
}

/** Skips spaces and tabs from `index`. */
function skipSpace(header: string, index: number): number {
  let at = index;

  while (header[at] === " " || header[at] === "\t") at += 1;

  return at;
}

/**
 * The parameters after the disposition type, by lower-case name. The first
 * of a repeated name wins. Malformed parts (no `=`, no name) are skipped.
 */
export function dispositionParameters(
  header: string,
): ReadonlyMap<string, string> {
  const parameters = new Map<string, string>();
  let index = header.indexOf(";");

  while (index !== -1 && index < header.length) {
    const nameStart = skipSpace(header, index + 1);
    const equals = header.indexOf("=", nameStart);
    const nextSemicolon = header.indexOf(";", nameStart);

    if (equals === -1) break;

    if (nextSemicolon !== -1 && nextSemicolon < equals) {
      index = nextSemicolon;
      continue;
    }

    const name = header.slice(nameStart, equals).trim().toLowerCase();
    const { value, end } = readValue(header, skipSpace(header, equals + 1));

    if (name !== "" && !parameters.has(name)) parameters.set(name, value);

    index = header.indexOf(";", end);
  }

  return parameters;
}

/** The last ASCII code point. */
const ASCII_MAX = 127;

/** Decodes `%XX` escapes into bytes; `null` when an escape is malformed. */
function percentBytes(text: string): Uint8Array | null {
  const bytes: number[] = [];
  let index = 0;

  while (index < text.length) {
    const character = text[index] ?? "";

    if (character === "%") {
      const hex = text.slice(index + 1, index + 3);

      if (!/^[0-9a-f]{2}$/iu.test(hex)) return null;

      bytes.push(Number.parseInt(hex, 16));
      index += 3;
    } else {
      const code = character.codePointAt(0) ?? 0;

      // Only ASCII may appear unescaped in an extended value.
      if (code > ASCII_MAX) return null;

      bytes.push(code);
      index += 1;
    }
  }

  return Uint8Array.from(bytes);
}

/**
 * Decodes an RFC 8187 extended value, `charset'language'value`. UTF-8 and
 * ISO-8859-1 are read; anything else, or a malformed value, gives `null`.
 */
export function decodeExtendedValue(raw: string): string | null {
  const match = /^([\w!#$%&+.^`|~-]+)'[^']*'(.*)$/su.exec(raw.trim());
  // Compared without hyphens: `UTF-8` gives `utf8`, `ISO-8859-1` gives `iso88591`.
  const charset = match?.[1]?.toLowerCase().replaceAll("-", "");
  const encoded = match?.[2];

  if (charset === undefined || encoded === undefined) return null;

  const bytes = percentBytes(encoded);

  if (bytes === null) return null;

  if (charset === "utf8") {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }

  if (charset === "iso88591") return String.fromCodePoint(...bytes);

  return null;
}

/** Reads a `Content-Disposition` header. A missing or empty header gives no type and no name. */
export function parseContentDisposition(
  header: string | null | undefined,
): ContentDisposition {
  const text = header?.trim() ?? "";

  if (text === "") return { type: null, fileName: null };

  const [rawType = ""] = text.split(";");
  const type = rawType.trim().toLowerCase();
  const parameters = dispositionParameters(text);
  const extended = parameters.get("filename*");
  const decoded = extended === undefined ? null : decodeExtendedValue(extended);

  const fileName =
    bareFileName(decoded) ?? bareFileName(parameters.get("filename") ?? null);

  return { type: type === "" || type.includes("=") ? null : type, fileName };
}

/** The bare, cleaned file name a `Content-Disposition` header gives, or `null`. */
export function dispositionFileName(
  header: string | null | undefined,
): string | null {
  return parseContentDisposition(header).fileName;
}
