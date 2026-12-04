/**
 * Recognises issue, decision and document keys in text, for the project
 * keys the reader can open. Pure: no DOM and no requests.
 *
 * The key shapes are the API's own:
 *
 * - a document, `PLAT-DOC-4`, which may name a revision as
 *   `PLAT-DOC-4 revision 2` (any case of the R; spaces, tabs or no-break
 *   spaces) or `PLAT-DOC-4/2`;
 * - a decision, `D-00042-PLAT` (five to ten digits);
 * - an issue, `PLAT-12` (no leading zero).
 *
 * A key counts only on its own. Not inside a longer word or a hyphenated
 * run (`XPLAT-12`, `PLAT-12-3`, `PLAT-2026-12`), not after a slash
 * (`feature/PLAT-12`), not in a word holding a web or e-mail address, and
 * not in a backtick code span. `UTF-8` and `ISO-8601` are never issue keys.
 * Keys are case-sensitive.
 */

export type RefKind = "decision" | "document" | "issue";

/** A key found in text. */
export interface RefMatch {
  readonly kind: RefKind;
  /** The key to look up: `PLAT-12`, `D-00042-PLAT` or `PLAT-DOC-4`. */
  readonly key: string;
  /** The project the key belongs to: `PLAT`. */
  readonly projectKey: string;
  /** The revision a document key names, else `null`. */
  readonly revision: number | null;
  /** The text as written, revision included; the tile shows this. */
  readonly label: string;
  /** Where the label starts in the text. */
  readonly index: number;
}

/** A recogniser for one set of project keys; make one with `compileRefPattern`. */
export interface RefPattern {
  /** The valid project keys it recognises. */
  readonly projectKeys: ReadonlySet<string>;
  readonly expression: RegExp;
}

/** The API's rule for project keys. */
export const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}$/u;

/** Names that look like issue keys but never are: a character encoding and a date standard. */
const NOT_KEYS = /^(?:ISO-8601|UTF-8)$/u;

/** A word holding one of these is an address. */
const ADDRESS = /:\/\/|www\.|mailto:/iu;

const NUMBER = String.raw`[1-9]\d{0,9}`;
const GAP = String.raw`[ \t ]+`;

/**
 * A recogniser for these project keys. Keys that break the API's rule are
 * left out; with none left there is nothing to find, and this is `null`.
 */
export function compileRefPattern(
  projectKeys: Iterable<string>,
): RefPattern | null {
  const valid = new Set<string>();

  for (const key of projectKeys) {
    const trimmed = key.trim();

    if (PROJECT_KEY_PATTERN.test(trimmed)) valid.add(trimmed);
  }

  if (valid.size === 0) return null;

  /* Keys are letters and digits only, so need no escaping. Longer keys
   * go first, so `PLATFORM-1` is not read as `PLAT` and the rest. */
  const keys = [...valid]
    .toSorted(
      (left, right) => right.length - left.length || left.localeCompare(right),
    )
    .join("|");

  const documentKey = String.raw`(?<document>(?:${keys})-DOC-${NUMBER})(?:${GAP}[Rr]evision${GAP}(?<revision>${NUMBER})|\/(?<slashRevision>${NUMBER}))?`;
  const decisionKey = String.raw`(?<decision>D-\d{5,10}-(?:${keys}))`;
  const issueKey = String.raw`(?<issue>(?:${keys})-${NUMBER})`;

  return {
    projectKeys: valid,
    expression: new RegExp(
      String.raw`(?<![\p{L}\p{N}_\-/])(?:${documentKey}|${decisionKey}|${issueKey})(?![\p{L}\p{N}_])(?!-\d)`,
      "gu",
    ),
  };
}

type Range = readonly [start: number, end: number];

/**
 * Backtick code spans, as Markdown reads them: a run of backticks up to the
 * next run of the same length. A run with no partner is plain text.
 */
export function codeSpanRanges(text: string): Range[] {
  if (!text.includes("`")) return [];

  const runs = Array.from(text.matchAll(/`+/gu), (run): Range => [
    run.index,
    run.index + run[0].length,
  ]);

  const ranges: Range[] = [];
  let open = 0;

  while (open < runs.length) {
    const close = partnerRun(runs, open);
    const start = runs[open]?.[0];
    const end = close === -1 ? undefined : runs[close]?.[1];

    if (start !== undefined && end !== undefined) ranges.push([start, end]);

    open = close === -1 ? open + 1 : close + 1;
  }

  return ranges;
}

/** The index of the next backtick run as long as the one at `open`, or -1. */
function partnerRun(runs: readonly Range[], open: number): number {
  const [start = 0, end = 0] = runs[open] ?? [];

  return runs.findIndex(
    (run, index) => index > open && run[1] - run[0] === end - start,
  );
}

/** Whitespace-separated words that hold a web or e-mail address. */
function addressRanges(text: string): Range[] {
  if (!ADDRESS.test(text)) return [];

  return Array.from(text.matchAll(/\S+/gu))
    .filter((word) => ADDRESS.test(word[0]))
    .map((word): Range => [word.index, word.index + word[0].length]);
}

function toMatch(
  groups: Partial<Record<string, string>>,
  label: string,
  index: number,
): RefMatch | null {
  const { document, revision, slashRevision, decision, issue } = groups;

  if (document !== undefined) {
    return {
      kind: "document",
      key: document,
      projectKey: document.slice(0, document.lastIndexOf("-DOC-")),
      revision: Number(revision ?? slashRevision ?? "") || null,
      label,
      index,
    };
  }

  if (decision !== undefined) {
    return {
      kind: "decision",
      key: decision,
      projectKey: decision.slice(decision.lastIndexOf("-") + 1),
      revision: null,
      label,
      index,
    };
  }

  if (issue === undefined || NOT_KEYS.test(issue)) return null;

  return {
    kind: "issue",
    key: issue,
    projectKey: issue.slice(0, issue.lastIndexOf("-")),
    revision: null,
    label,
    index,
  };
}

/** Every key in the text, in order; none when there is no pattern. */
export function findRefs(text: string, pattern: RefPattern | null): RefMatch[] {
  if (pattern === null || !text.includes("-")) return [];

  const excluded = [...codeSpanRanges(text), ...addressRanges(text)];
  const found: RefMatch[] = [];

  for (const match of text.matchAll(pattern.expression)) {
    const label = match[0];
    const start = match.index;
    const end = start + label.length;

    if (excluded.some(([from, to]) => start < to && from < end)) continue;

    const ref = toMatch(match.groups ?? {}, label, start);

    if (ref !== null) found.push(ref);
  }

  return found;
}
