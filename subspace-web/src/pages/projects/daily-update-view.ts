/** How the initiative page shows one morning briefing. */
import { formatDate } from "@/lib/format/dates.ts";

const isoDate = /^\d{4}-\d{2}-\d{2}$/u;

const longDate = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

/**
 * A report date as a heading, "Thursday 3 December 2026": a calendar date,
 * read in UTC so it never moves in the reader's time zone, with no comma
 * after the weekday. Anything that is not a date is shown as given.
 */
export function reportDateHeading(reportDate: string) {
  const date = new Date(`${reportDate}T00:00:00Z`);

  if (!isoDate.test(reportDate) || Number.isNaN(date.getTime()))
    return reportDate;

  const parts = longDate.formatToParts(date);

  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((item) => item.type === type)?.value ?? "";

  return `${part("weekday")} ${part("day")} ${part("month")} ${part("year")}`;
}

function localDay(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");

  return `${date.getFullYear()}-${month}-${day}`;
}

/**
 * When a briefing was published, in the reader's time zone: "Published
 * 08:30" on its report date, otherwise "Published 23 Nov 2026 at 09:02".
 * Empty when the time cannot be read.
 */
export function publishedLine(reportDate: string, publishedAt: string) {
  const at = new Date(publishedAt);

  if (Number.isNaN(at.getTime())) return "";

  return `Published ${formatDate(at, localDay(at) === reportDate ? "time" : "datetime")}`;
}

const headingLine = /^ {0,3}#{1,6}[ \t]+(?<text>.*?)(?:[ \t]+#+)?[ \t]*$/u;

const namedReferences: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

const characterReference =
  /&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z]+));/gu;

function decodeReference(
  match: string,
  decimal: string | undefined,
  hex: string | undefined,
  named: string | undefined,
) {
  if (named !== undefined) return namedReferences[named] ?? match;

  const code =
    decimal === undefined ? Number.parseInt(hex ?? "", 16) : Number(decimal);

  return code > 0 && code <= 0x10_ff_ff ? String.fromCodePoint(code) : match;
}

function decode(text: string) {
  return text.replaceAll(characterReference, decodeReference);
}

function comparable(text: string) {
  return text
    .replaceAll(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .toLocaleLowerCase("en-GB");
}

/**
 * The briefing without a first heading that only repeats the initiative's
 * name (the page already shows it), and without the blank lines after it.
 * Names are compared ignoring case, runs of white space and character
 * references; any other first heading stays.
 */
export function withoutNameHeading(
  body: string,
  initiativeName: string | null,
) {
  const name = initiativeName === null ? "" : comparable(initiativeName);

  if (name === "") return body;

  const lines = body.split("\n");
  const first = lines.findIndex((line) => line.trim() !== "");
  const line = first === -1 ? undefined : lines[first];

  const heading =
    line === undefined ? null : headingLine.exec(line.replace(/\r$/u, ""));

  const text = heading?.groups?.["text"];

  if (text === undefined || comparable(decode(text)) !== name) return body;

  return lines
    .slice(first + 1)
    .join("\n")
    .replace(/^(?:[ \t]*\r?\n)+/u, "");
}
