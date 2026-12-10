/**
 * Plain-text helpers. The view never renders Markdown or HTML from the API: descriptions and
 * decision text are reduced to plain text and inserted as text nodes.
 */

const ellipsis = "…";

/** Reduce Markdown to readable plain text on one line. */
export function plainText(markdown: string | null | undefined): string {
  if (!markdown) return "";
  return (
    markdown
      .replace(/\r\n?/gu, "\n")
      // Fenced code: keep the code, drop the fences and language tag.
      .replace(/^ {0,3}(```|~~~)[^\n]*$/gmu, "")
      // Autolinks keep their address; other HTML comments and tags go.
      .replace(/<((?:https?|mailto):[^>\s]+)>/giu, "$1")
      .replace(/<!-{2}[\s\S]*?-{2}>/gu, " ")
      .replace(/<\/?[a-z][^>]*>/giu, " ")
      // Images keep their alt text, links their text.
      .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
      .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, "$1")
      // Reference definitions.
      .replace(/^ {0,3}\[[^\]]+\]:\s+\S+.*$/gmu, "")
      // Headings, quotes, list markers, task boxes and rules at the start of a line.
      .replace(/^ {0,3}#{1,6}\s+/gmu, "")
      .replace(/^ {0,3}>\s?/gmu, "")
      .replace(/^ {0,3}(?:[-*_]\s*){3,}$/gmu, "")
      .replace(/^\s*(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?/gmu, "")
      // Table alignment rows, then the cells of each table row.
      .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+(?:\s*:?-{3,}:?\s*)?$/gmu, "")
      .replace(/^\s*\|(.*)$/gmu, (_row, cells: string) =>
        cells
          .split("|")
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(" · "),
      )
      // Emphasis, strike and inline code; underscores only around whole words.
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/gu, "$2")
      .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/gu, "$1$2")
      .replace(/(^|[^\w])_(?=\S)([^_\n]*?\S)_(?!\w)/gu, "$1$2")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/gu, "$1")
      .replace(/`+([^`]+)`+/gu, "$1")
      .replace(/\s+/gu, " ")
      .trim()
  );
}

/** Shorten plain text to `max` characters, at a word boundary where one is near. */
export function truncate(text: string, max: number): string {
  const clean = text.replace(/\s+/gu, " ").trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, Math.max(1, max - 1));
  // A cut that already ends a word keeps it; otherwise go back to the last space if it is near.
  const space = clean.charAt(cut.length) === " " ? cut.length : cut.lastIndexOf(" ");
  const base = space > max * 0.6 ? cut.slice(0, space) : cut;
  return `${base.replace(/[\s,;:.·-]+$/u, "")}${ellipsis}`;
}

/** Plain text of Markdown, shortened. */
export function excerpt(markdown: string | null | undefined, max = 280): string {
  return truncate(plainText(markdown), max);
}

export type Clock = { now: Date; locale: string; timeZone?: string | undefined };

const safeLocale = (locale: string) => {
  try {
    return Intl.DateTimeFormat.supportedLocalesOf([locale]).length ? locale : "en-GB";
  } catch {
    return "en-GB";
  }
};

function validDate(iso: string | null | undefined) {
  if (!iso) return null;
  const date = new Date(iso);
  return Number.isNaN(date.valueOf()) ? null : date;
}

/** "14:05" in the host's locale and time zone. */
export function formatTime(iso: string | null | undefined, clock: Clock): string {
  const date = validDate(iso);
  if (!date) return "";
  return new Intl.DateTimeFormat(safeLocale(clock.locale), {
    hour: "2-digit",
    minute: "2-digit",
    ...(clock.timeZone ? { timeZone: clock.timeZone } : {}),
  }).format(date);
}

/** "10 Dec" this year, "10 Dec 2025" otherwise. Takes a timestamp or a calendar date. */
export function formatDate(iso: string | null | undefined, clock: Clock): string {
  const dateOnly = typeof iso === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(iso);
  const date = validDate(dateOnly ? `${iso}T12:00:00Z` : iso);
  if (!date) return "";
  const zone = dateOnly ? "UTC" : clock.timeZone;
  const year = (value: Date) =>
    new Intl.DateTimeFormat("en-GB", { year: "numeric", ...(zone ? { timeZone: zone } : {}) })
      .format(value)
      .trim();
  return new Intl.DateTimeFormat(safeLocale(clock.locale), {
    day: "numeric",
    month: "short",
    ...(year(date) === year(clock.now) ? {} : { year: "numeric" }),
    ...(zone ? { timeZone: zone } : {}),
  }).format(date);
}

/** "just now", "5 minutes ago", "yesterday", then a date. */
export function formatRelative(iso: string | null | undefined, clock: Clock): string {
  const date = validDate(iso);
  if (!date) return "";
  const seconds = Math.round((clock.now.valueOf() - date.valueOf()) / 1000);
  if (seconds < 45 && seconds > -45) return "just now";
  const relative = new Intl.RelativeTimeFormat(safeLocale(clock.locale), { numeric: "auto" });
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return relative.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relative.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (Math.abs(days) < 7) return relative.format(-days, "day");
  return formatDate(iso, clock);
}

/** Join the present parts with a middle dot. */
export function joinParts(parts: ReadonlyArray<string | null | undefined | false>): string {
  return parts
    .filter((part): part is string => typeof part === "string" && part !== "")
    .join(" · ");
}

/** "1 pull request", "3 pull requests". */
export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString("en-GB")} ${count === 1 ? one : many}`;
}

/** "4 issues", or "First 4 issues" while more pages remain. Empty for no rows. */
export function countLabel(count: number, noun: string, more: boolean): string {
  if (count === 0) return "";
  return more ? `First ${plural(count, noun)}` : plural(count, noun);
}

/** "atRisk" → "At risk". */
export function humanise(value: string): string {
  const words = value
    .replace(/[_-]+/gu, " ")
    .replace(/([a-z\d])([A-Z])/gu, "$1 $2")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
