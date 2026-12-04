/**
 * Reads an Excel number format code into sections of tokens. A code has up
 * to four sections, `positive;negative;zero;text`. Anything the formatter
 * does not support (conditions, fractions, unknown letters or brackets)
 * marks its section unsupported, and the value then shows as General.
 */

export type DigitPlaceholder = "#" | "0" | "?";

export type FormatToken =
  | { readonly kind: "at" }
  | { readonly kind: "comma" }
  | { readonly kind: "date"; readonly code: string }
  | { readonly kind: "digit"; readonly placeholder: DigitPlaceholder }
  | { readonly kind: "exponent"; readonly showPlus: boolean }
  | { readonly kind: "general" }
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "percent" }
  | { readonly kind: "point" }
  | { readonly kind: "slash" };

export interface FormatSection {
  readonly tokens: readonly FormatToken[];
  /** False when the section uses something the formatter does not support. */
  readonly supported: boolean;
}

/** Colour names in brackets, which a preview ignores. */
const COLOUR =
  /^(?:black|blue|cyan|green|magenta|red|white|yellow|colou?r\s*\d{1,2})$/iu;

/** Elapsed time in brackets: `[h]`, `[mm]`, `[ss]`. */
const ELAPSED = /^(?:h+|m+|s+)$/iu;

/** Characters that act on their own in a format code. */
const SYMBOLS: Readonly<Record<string, FormatToken>> = {
  "%": { kind: "percent" },
  ",": { kind: "comma" },
  ".": { kind: "point" },
  "/": { kind: "slash" },
  "@": { kind: "at" },
};

/** The most sections a code has. */
const MAX_SECTIONS = 4;

/** Characters whose next character belongs to them (`\x`, `_x`, `*x`). */
const PAIRED = new Set(["*", "\\", "_"]);

/** The index just past a run that starts at `start` and ends at `close`, or the end. */
function pastRun(code: string, start: number, close: string): number {
  const end = code.indexOf(close, start + 1);

  return end === -1 ? code.length : end + 1;
}

/** Splits a code at `;`, outside quotes, brackets and escapes, into at most four sections. */
export function splitSections(code: string): string[] {
  const sections: string[] = [];
  let start = 0;
  let index = 0;

  while (index < code.length) {
    const character = code[index] ?? "";

    if (character === '"') index = pastRun(code, index, '"');
    else if (character === "[") index = pastRun(code, index, "]");
    else if (PAIRED.has(character)) index += 2;
    else {
      if (character === ";") {
        sections.push(code.slice(start, index));
        start = index + 1;
      }

      index += 1;
    }
  }

  sections.push(code.slice(start));

  return sections.slice(0, MAX_SECTIONS);
}

interface Step {
  readonly tokens: readonly FormatToken[];
  readonly next: number;
  readonly supported: boolean;
}

function step(next: number, ...tokens: FormatToken[]): Step {
  return { tokens, next, supported: true };
}

function unsupported(next: number): Step {
  return { tokens: [], next, supported: false };
}

/** A bracketed part: a colour (ignored), a currency or locale, elapsed time, or unsupported. */
function readBracket(section: string, index: number): Step {
  const next = pastRun(section, index, "]");
  const inner = section.slice(index + 1, next - 1);

  if (COLOUR.test(inner)) return step(next);

  if (inner.startsWith("$")) {
    // `[$£-809]` is a currency symbol and a locale; `[$-409]` a locale alone.
    const [symbol = ""] = inner.slice(1).split("-");

    return symbol === ""
      ? step(next)
      : step(next, { kind: "literal", text: symbol });
  }

  if (ELAPSED.test(inner))
    return step(next, { kind: "date", code: `[${inner.toLowerCase()}]` });

  // Conditions such as `[>100]`, and anything else.
  return unsupported(next);
}

/** The code of the last date token before `tokens`' end, skipping literals. */
function lastDateCode(tokens: readonly FormatToken[]): string | null {
  for (let index = tokens.length - 1; index >= 0; index--) {
    const token = tokens[index];

    if (token?.kind === "date") return token.code;

    if (token?.kind !== "literal") return null;
  }

  return null;
}

/** A run of the same date letter: `yyyy`, `mmm`, `ss`. */
function readDateRun(section: string, index: number, letter: string): Step {
  let end = index;

  while (end < section.length && section[end]?.toLowerCase() === letter) end++;

  return step(end, { kind: "date", code: letter.repeat(end - index) });
}

/** Words and letters: General, AM/PM, A/P, exponents and date parts. */
function readWord(
  section: string,
  index: number,
  tokens: readonly FormatToken[],
): Step | null {
  const rest = section.slice(index);
  const lower = rest.toLowerCase();
  const character = rest[0] ?? "";

  if (lower.startsWith("general")) return step(index + 7, { kind: "general" });

  if (lower.startsWith("am/pm"))
    return step(index + 5, { kind: "date", code: rest.slice(0, 5) });

  if (lower.startsWith("a/p"))
    return step(index + 3, { kind: "date", code: rest.slice(0, 3) });

  if (
    (character === "E" || character === "e") &&
    (rest[1] === "+" || rest[1] === "-")
  ) {
    return step(index + 2, { kind: "exponent", showPlus: rest[1] === "+" });
  }

  const letter = character.toLowerCase();

  if ("dhmsy".includes(letter) && letter !== "")
    return readDateRun(section, index, letter);

  if (
    character === "." &&
    rest[1] === "0" &&
    lastDateCode(tokens)?.startsWith("s") === true
  ) {
    // Fractions of a second: `ss.00`.
    let end = index + 1;

    while (section[end] === "0") end++;

    return step(end, { kind: "date", code: section.slice(index, end) });
  }

  return null;
}

/** One token (or none) at `index`. */
function readStep(
  section: string,
  index: number,
  tokens: readonly FormatToken[],
): Step {
  const character = section[index] ?? "";

  switch (character) {
    case '"': {
      const next = pastRun(section, index, '"');

      const end =
        section[next - 1] === '"' && next - 1 > index ? next - 1 : next;

      return step(next, {
        kind: "literal",
        text: section.slice(index + 1, end),
      });
    }

    case "\\": {
      return step(index + 2, {
        kind: "literal",
        text: section[index + 1] ?? "",
      });
    }

    case "_": {
      // Space the width of the next character.
      return step(index + 2, { kind: "literal", text: " " });
    }

    case "*": {
      // Repeat the next character to fill the cell: nothing to fill in a preview.
      return step(index + 2);
    }

    case "[": {
      return readBracket(section, index);
    }

    case "#":
    case "0":
    case "?": {
      return step(index + 1, { kind: "digit", placeholder: character });
    }

    default: {
      return readOther(section, index, tokens, character);
    }
  }
}

function readOther(
  section: string,
  index: number,
  tokens: readonly FormatToken[],
  character: string,
): Step {
  const word = readWord(section, index, tokens);

  if (word !== null) return word;

  const symbol = SYMBOLS[character];

  if (symbol !== undefined) return step(index + 1, symbol);

  if (/\p{L}/u.test(character)) return unsupported(index + 1);

  return step(index + 1, { kind: "literal", text: character });
}

/** Reads one section into tokens. */
export function tokeniseSection(section: string): FormatSection {
  const tokens: FormatToken[] = [];
  let supported = true;
  let index = 0;

  while (index < section.length) {
    const next = readStep(section, index, tokens);

    tokens.push(...next.tokens);
    supported &&= next.supported;
    index = Math.max(next.next, index + 1);
  }

  return { tokens, supported };
}

const compiled = new Map<string, readonly FormatSection[]>();
const MAX_COMPILED = 500;

/** A code's sections, read once and kept (up to 500 codes). */
export function compileFormat(code: string): readonly FormatSection[] {
  const known = compiled.get(code);

  if (known !== undefined) return known;

  const sections = splitSections(code).map((section) =>
    tokeniseSection(section),
  );

  if (compiled.size >= MAX_COMPILED) compiled.clear();

  compiled.set(code, sections);

  return sections;
}
