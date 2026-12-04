/**
 * Decimal rounding as Excel shows numbers: the value is first taken to 15
 * significant digits (Excel's precision), then rounded half away from zero
 * on its decimal digits, so 1.005 shows as 1.01 rather than the 1.00 that
 * binary rounding gives. Works on digit strings, so big and tiny values
 * keep every digit.
 */

/** Excel keeps 15 significant digits. */
const EXCEL_PRECISION = 15;

/** A non-negative number split at its decimal point. */
export interface DecimalParts {
  /** The digits before the point, without leading zeros; `"0"` for none. */
  readonly whole: string;
  /** Exactly the requested number of digits after the point. */
  readonly fraction: string;
}

/** Adds one to a string of decimal digits. */
function increment(digits: string): string {
  const characters = Array.from(digits);

  for (let index = characters.length - 1; index >= 0; index--) {
    if (characters[index] === "9") {
      characters[index] = "0";
    } else {
      characters[index] = String(Number(characters[index]) + 1);

      return characters.join("");
    }
  }

  return `1${characters.join("")}`;
}

/** The digits of a non-negative finite number and where its point falls. */
function digitsOf(value: number): { digits: string; point: number } {
  const match = /^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/u.exec(
    value.toPrecision(EXCEL_PRECISION),
  );

  const whole = match?.[1] ?? "0";
  const fraction = match?.[2] ?? "";
  const exponent = Number(match?.[3] ?? "0");

  return { digits: whole + fraction, point: whole.length + exponent };
}

/**
 * A non-negative finite number rounded to `places` decimal places, half away
 * from zero, after Excel's 15 significant digits.
 */
export function roundDecimal(value: number, places: number): DecimalParts {
  const { digits, point } = digitsOf(Math.abs(value));
  let padded = digits;
  let at = point;

  if (at < 0) {
    padded = "0".repeat(-at) + padded;
    at = 0;
  }

  if (padded.length < at + places + 1)
    padded = padded.padEnd(at + places + 1, "0");

  let kept = padded.slice(0, at + places);

  if (Number(padded[at + places] ?? "0") >= 5)
    kept = increment(kept === "" ? "0" : kept);

  const wholeLength = kept.length - places;
  const whole = kept.slice(0, wholeLength).replace(/^0+(?=\d)/u, "");

  return {
    whole: whole === "" ? "0" : whole,
    fraction: kept.slice(wholeLength),
  };
}

/** The power of ten of a positive number's first significant digit, after 15-digit rounding. */
export function decimalExponent(value: number): number {
  const [, exponent = "0"] = Math.abs(value)
    .toExponential(EXCEL_PRECISION - 1)
    .split("e");

  return Number(exponent);
}

const GENERAL_DIGITS = 11;
const GENERAL_LARGE = 1e11;
const GENERAL_SMALL = 1e-9;
const SCIENTIFIC_DECIMALS = 5;

/** `1.23457E+11`: five decimals at most, trailing zeros dropped, a two-digit exponent at least. */
export function generalScientific(value: number): string {
  const [mantissa = "0", exponent = "0"] = value
    .toExponential(SCIENTIFIC_DECIMALS)
    .split("e");

  const trimmed = mantissa.includes(".")
    ? mantissa.replace(/\.?0+$/u, "")
    : mantissa;

  const power = Number(exponent);

  return `${trimmed}E${power < 0 ? "-" : "+"}${String(Math.abs(power)).padStart(2, "0")}`;
}

/**
 * The General format: the value to 11 significant digits, without trailing
 * zeros, in scientific notation when it is very big or very small.
 */
export function formatGeneral(value: number): string {
  if (!Number.isFinite(value)) return String(value);

  if (value === 0) return "0";

  const magnitude = Math.abs(value);

  if (magnitude >= GENERAL_LARGE || magnitude < GENERAL_SMALL)
    return generalScientific(value);

  const text = String(Number(value.toPrecision(GENERAL_DIGITS)));

  return text.includes("e") ? generalScientific(value) : text;
}
