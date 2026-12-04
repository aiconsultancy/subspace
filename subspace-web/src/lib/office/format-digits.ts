import { decimalExponent, roundDecimal } from "./decimal.ts";

import type { DigitPlaceholder, FormatToken } from "./format-code.ts";

/**
 * Shows a non-negative number through a section's digit placeholders:
 * `0` pads with zeros, `?` with spaces, `#` not at all; a comma between
 * integer placeholders groups thousands, commas after them divide by 1,000
 * each; `%` multiplies by 100; `E+` and `E-` give scientific notation.
 * Literal text between integer placeholders takes its place among the
 * digits (`000-000`). Fractions (`# ?/?`) are not supported.
 */

/** Where the parts of a numeric section are. */
interface Layout {
  readonly tokens: readonly FormatToken[];
  /** Token indexes of the integer placeholders. */
  readonly integer: readonly number[];
  /** Token indexes of the fraction placeholders. */
  readonly fraction: readonly number[];
  /** Token indexes of the exponent placeholders. */
  readonly exponentDigits: readonly number[];
  readonly point: number;
  readonly exponent: number;
  readonly grouping: boolean;
  /** Powers of 1,000 to divide by. */
  readonly scaling: number;
  readonly percents: number;
}

function placeholderAt(
  tokens: readonly FormatToken[],
  index: number,
): DigitPlaceholder | null {
  const token = tokens[index];

  return token?.kind === "digit" ? token.placeholder : null;
}

/** How many commas follow `index` directly. */
function commasAfter(tokens: readonly FormatToken[], index: number): number {
  let count = 0;

  while (tokens[index + 1 + count]?.kind === "comma") count++;

  return count;
}

function indexesOf(
  tokens: readonly FormatToken[],
  kind: FormatToken["kind"],
): number[] {
  return tokens.flatMap((token, index) => (token.kind === kind ? [index] : []));
}

function hasKindBetween(
  tokens: readonly FormatToken[],
  kind: FormatToken["kind"],
  from: number,
  to: number,
): boolean {
  return tokens.slice(from + 1, to).some((token) => token.kind === kind);
}

/** Reads where everything is, or `null` for a layout the formatter does not support. */
function layoutOf(tokens: readonly FormatToken[]): Layout | null {
  const digits = indexesOf(tokens, "digit");
  const points = indexesOf(tokens, "point");
  const exponents = indexesOf(tokens, "exponent");
  const point = points[0] ?? -1;
  const exponent = exponents[0] ?? -1;
  const last = digits.at(-1) ?? -1;

  if (digits.length === 0 || points.length > 1 || exponents.length > 1)
    return null;

  if (tokens.some((token) => token.kind === "slash" || token.kind === "at"))
    return null;

  if (tokens.some((token) => token.kind === "date" || token.kind === "general"))
    return null;

  if (exponent !== -1 && point > exponent) return null;

  const integerEnd =
    point === -1 ? (exponent === -1 ? last + 1 : exponent) : point;

  const fractionEnd = exponent === -1 ? tokens.length : exponent;
  const integer = digits.filter((index) => index < integerEnd);

  const fraction =
    point === -1
      ? []
      : digits.filter((index) => index > point && index < fractionEnd);

  const exponentDigits =
    exponent === -1 ? [] : digits.filter((index) => index > exponent);

  const lastInteger = integer.at(-1) ?? -1;
  const lastFraction = fraction.at(-1) ?? point;

  // Text inside the decimals, or between the point and them, is not supported.
  if (point !== -1 && hasKindBetween(tokens, "literal", point, lastFraction))
    return null;

  const firstInteger = integer[0] ?? -1;

  const grouping =
    firstInteger !== -1 &&
    hasKindBetween(tokens, "comma", firstInteger, lastInteger);

  const scaling =
    (lastInteger === -1 ? 0 : commasAfter(tokens, lastInteger)) +
    (last === lastInteger ? 0 : commasAfter(tokens, last));

  return {
    tokens,
    integer,
    fraction,
    exponentDigits,
    point,
    exponent,
    grouping,
    scaling,
    percents: indexesOf(tokens, "percent").length,
  };
}

/** Adds thousands separators to a run of digits. */
function group(digits: string): string {
  return digits.replaceAll(/\B(?=(?:\d{3})+$)/gu, ",");
}

/** The integer part, filled into its placeholders and literals from the right. */
function renderInteger(layout: Layout, whole: string): string | null {
  const first = layout.integer[0];
  const last = layout.integer.at(-1);

  if (first === undefined || last === undefined)
    return whole === "0" ? "" : whole;

  const slots = layout.tokens
    .slice(first, last + 1)
    .filter((token) => token.kind !== "comma");

  const hasLiterals = slots.some((token) => token.kind === "literal");

  if (hasLiterals && layout.grouping) return null;

  let remaining = whole === "0" ? "" : whole;
  let text = "";

  for (let index = slots.length - 1; index >= 0; index--) {
    const slot = slots[index];

    if (slot?.kind === "literal") {
      text = slot.text + text;
    } else if (slot?.kind === "digit") {
      const digit = remaining.slice(-1);

      remaining = remaining.slice(0, -1);

      if (digit !== "") text = digit + text;
      else if (slot.placeholder === "0") text = `0${text}`;
      else if (slot.placeholder === "?") text = ` ${text}`;
    }
  }

  text = remaining + text;

  if (!layout.grouping) return text;

  const padding = /^ */u.exec(text)?.[0] ?? "";

  return padding + group(text.slice(padding.length));
}

/** The decimals, with optional trailing zeros dropped (`#`) or turned into spaces (`?`). */
function renderFraction(layout: Layout, fraction: string): string {
  const characters = Array.from(fraction);

  for (let index = characters.length - 1; index >= 0; index--) {
    if (characters[index] !== "0") break;

    const placeholder = placeholderAt(
      layout.tokens,
      layout.fraction[index] ?? -1,
    );

    if (placeholder === "#") characters[index] = "";
    else if (placeholder === "?") characters[index] = " ";
    else break;
  }

  return characters.join("");
}

interface Rendered {
  readonly integer: string;
  readonly fraction: string;
  readonly exponent: string;
}

function renderFixed(layout: Layout, value: number): Rendered | null {
  const { whole, fraction } = roundDecimal(value, layout.fraction.length);
  const integer = renderInteger(layout, whole);

  return integer === null
    ? null
    : { integer, fraction: renderFraction(layout, fraction), exponent: "" };
}

/** Scientific notation, with the exponent a multiple of the integer placeholders for `##0.0E+0`. */
function renderScientific(layout: Layout, value: number): Rendered | null {
  const placeholders = layout.integer.map((index) =>
    placeholderAt(layout.tokens, index),
  );

  const step = placeholders.length;

  const engineering =
    step > 1 && placeholders.slice(0, -1).every((item) => item === "#");

  if (step === 0 || (step > 1 && !engineering)) return null;

  let power =
    value === 0 ? 0 : Math.floor(decimalExponent(value) / step) * step;

  let parts = roundDecimal(value / 10 ** power, layout.fraction.length);

  if (parts.whole.length > step) {
    power += step;
    parts = roundDecimal(value / 10 ** power, layout.fraction.length);
  }

  const exponentToken = layout.tokens[layout.exponent];
  const showPlus = exponentToken?.kind === "exponent" && exponentToken.showPlus;

  const zeros = layout.exponentDigits.filter(
    (index) => placeholderAt(layout.tokens, index) === "0",
  ).length;

  const positiveSign = showPlus ? "+" : "";
  const sign = power < 0 ? "-" : positiveSign;
  const integer = renderInteger(layout, parts.whole);

  if (integer === null) return null;

  return {
    integer,
    fraction: renderFraction(layout, parts.fraction),
    exponent: `E${sign}${String(Math.abs(power)).padStart(zeros, "0")}`,
  };
}

/** Writes the section out, placing each rendered part at its first token. */
function assemble(layout: Layout, rendered: Rendered): string {
  const pieces: string[] = [];
  const integerAt = layout.integer[0] ?? layout.point;

  const integerSpan = new Set(
    layout.tokens.flatMap((_token, index) =>
      index >= (layout.integer[0] ?? 0) &&
      index <= (layout.integer.at(-1) ?? -1)
        ? [index]
        : [],
    ),
  );

  if (integerAt === -1) pieces.push(rendered.integer);

  for (const [index, token] of layout.tokens.entries()) {
    if (index === integerAt) pieces.push(rendered.integer);

    if (index === layout.point) pieces.push(".");

    if (index === layout.fraction[0]) pieces.push(rendered.fraction);

    if (index === layout.exponent) pieces.push(rendered.exponent);

    if (token.kind === "percent") pieces.push("%");

    if (token.kind === "literal" && !integerSpan.has(index))
      pieces.push(token.text);
  }

  return pieces.join("");
}

/** Shows a non-negative number through a section with digit placeholders, or `null` if unsupported. */
export function formatDigits(
  value: number,
  tokens: readonly FormatToken[],
): string | null {
  const layout = layoutOf(tokens);

  if (layout === null) return null;

  const scaled = (value * 100 ** layout.percents) / 1000 ** layout.scaling;

  if (!Number.isFinite(scaled)) return null;

  const rendered =
    layout.exponent === -1
      ? renderFixed(layout, scaled)
      : renderScientific(layout, scaled);

  return rendered === null ? null : assemble(layout, rendered);
}
