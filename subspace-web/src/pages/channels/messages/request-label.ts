import { formatDate } from "@/lib/format/dates.ts";

import type { RequestOutcome, RequestProgress } from "@/lib/irc/requests.ts";

const units = [
  [3_600_000, "h"],
  [60_000, "min"],
  [1000, "s"],
] as const;

/** `4 min 2 s`: at most two units, and never nothing. */
export function formatDuration(milliseconds: number) {
  let rest = Math.max(1000, milliseconds);
  const parts: string[] = [];

  for (const [size, unit] of units) {
    const count = Math.floor(rest / size);

    if (count > 0) parts.push(`${count} ${unit}`);
    // `1 h`, and not `1 h 5 s`.
    else if (parts.length > 0) break;

    rest -= count * size;
  }

  return parts.slice(0, 2).join(" ");
}

const pad = (value: number) => value.toString().padStart(2, "0");

/** `3:31`, for a time that runs. */
export function formatClock(milliseconds: number) {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);

  return minutes < 60
    ? `${minutes}:${pad(seconds % 60)}`
    : `${Math.floor(minutes / 60)}:${pad(minutes % 60)}:${pad(seconds % 60)}`;
}

type Officer = RequestProgress["officers"][number];

/** An officer's report is out of date once its time has come. */
export const isStale = ({ stale, staleFrom }: Officer, now: number) =>
  stale || (staleFrom !== null && now >= staleFrom);

const endings: Readonly<Record<RequestOutcome, string>> = {
  completed: "Done in",
  failed: "Failed after",
  noOutput: "No output after",
};

/** How one officer's work on a request stands, such as `Done in 4 min 2 s`. */
export function progressLabel(officer: Officer, asked: number, now: number) {
  const { label, active, outcome, reported, took } = officer;

  if (outcome !== null)
    return took === null
      ? label
      : `${endings[outcome]} ${formatDuration(took)}`;

  if (isStale(officer, now))
    return `${label}, last update ${formatDate(new Date(reported), "time")}`;

  return active ? `${label} ${formatClock(now - asked)}` : label;
}

/** Whether what `progressLabel` says of a report changes by itself. */
export const changesWithTime = ({ active, stale, staleFrom }: Officer) =>
  !stale && (active || staleFrom !== null);

/** What needs a look first: a failure, then work that goes on. */
const urgency = ({ outcome }: Officer) =>
  ["failed", null, "noOutput", "completed"].indexOf(outcome);

/** Several officers on one request: the worst ending first, then the longest time. */
export const byUrgency = (left: Officer, right: Officer) =>
  urgency(left) - urgency(right) || (right.took ?? 0) - (left.took ?? 0);

export type RequestState = "done" | "failed" | "quiet" | "running";

/** How a request stands as a whole; only one that every officer did is done. */
export function requestState(
  officers: readonly Officer[],
  now: number,
): RequestState {
  if (officers.some((officer) => officer.active && !isStale(officer, now)))
    return "running";

  if (officers.some(({ outcome }) => outcome === "failed")) return "failed";

  return officers.every(({ outcome }) => outcome === "completed")
    ? "done"
    : "quiet";
}

export const replyCount = (count: number) =>
  `${count} ${count === 1 ? "reply" : "replies"}`;
