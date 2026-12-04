import { formatGeneral } from "./decimal.ts";
import { compileFormat } from "./format-code.ts";
import { formatDate } from "./format-date.ts";
import { formatDigits } from "./format-digits.ts";

import type { FormatSection } from "./format-code.ts";

/**
 * Formats a cell's number as Excel shows it, from its number format code:
 * General, fixed decimals, thousands and scaling, percentages, scientific
 * notation, quoted and escaped text, currency such as `[$£-809]`, the
 * positive, negative and zero sections (colours ignored), and dates and
 * times in both date systems. A code it does not support, such as a
 * condition or a fraction, shows the value as General: never a wrongly
 * formatted one.
 */

/**
 * The built-in formats (ECMA-376 Part 1, 18.8.30). The locale-dependent
 * short date (14) and date and time (22) use the British forms; IDs not
 * listed, including the locale-dependent currencies and the East Asian
 * ones, show as General.
 */
export const BUILT_IN_FORMATS: Readonly<Record<number, string>> = {
  0: "General",
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  12: "# ?/?",
  13: "# ??/??",
  14: "dd/mm/yyyy",
  15: "d-mmm-yy",
  16: "d-mmm",
  17: "mmm-yy",
  18: "h:mm AM/PM",
  19: "h:mm:ss AM/PM",
  20: "h:mm",
  21: "h:mm:ss",
  22: "dd/mm/yyyy hh:mm",
  37: "#,##0 ;(#,##0)",
  38: "#,##0 ;[Red](#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;[Red](#,##0.00)",
  45: "mm:ss",
  46: "[h]:mm:ss",
  47: "mm:ss.0",
  48: "##0.0E+0",
  49: "@",
};

/** The format code for a built-in ID, or General. */
export function builtInFormat(id: number): string {
  return BUILT_IN_FORMATS[id] ?? "General";
}

/** True when a code's first section formats dates or times. */
export function isDateFormat(code: string): boolean {
  const [first] = compileFormat(code);

  return first?.tokens.some((token) => token.kind === "date") ?? false;
}

function hasKind(section: FormatSection, kind: string): boolean {
  return section.tokens.some((token) => token.kind === kind);
}

/** A section with no digits: General or `@` shows the value, and text alone shows as written. */
function formatPlain(value: number, section: FormatSection): string | null {
  let shown = false;
  const pieces: string[] = [];

  for (const token of section.tokens) {
    if (token.kind === "literal") {
      pieces.push(token.text);
    } else if (token.kind === "general" || token.kind === "at") {
      if (!shown) pieces.push(formatGeneral(value));

      shown = true;
    } else {
      return null;
    }
  }

  return pieces.join("");
}

function formatSection(
  value: number,
  section: FormatSection,
  date1904: boolean,
  negative: boolean,
): string | null {
  if (!section.supported) return null;

  // A date has no negative form: Excel shows hashes, the preview General.
  if (hasKind(section, "date"))
    return negative ? null : formatDate(value, section.tokens, date1904);

  if (hasKind(section, "digit")) return formatDigits(value, section.tokens);

  return formatPlain(value, section);
}

/** Picks the section for a value: positive, negative, zero; a lone section takes all. */
function chooseSection(
  sections: readonly FormatSection[],
  value: number,
): { section: FormatSection | undefined; minus: boolean } {
  if (value < 0) {
    return sections.length >= 2
      ? { section: sections[1], minus: false }
      : { section: sections[0], minus: true };
  }

  if (value === 0 && sections.length >= 3)
    return { section: sections[2], minus: false };

  return { section: sections[0], minus: false };
}

/** The text Excel shows for a number in a cell with this format code. */
export function formatExcelNumber(
  value: number,
  code: string,
  date1904 = false,
): string {
  if (!Number.isFinite(value)) return formatGeneral(value);

  const { section, minus } = chooseSection(compileFormat(code), value);

  const text =
    section === undefined
      ? null
      : formatSection(Math.abs(value), section, date1904, value < 0);

  if (text === null) return formatGeneral(value);

  return minus ? `-${text}` : text;
}
