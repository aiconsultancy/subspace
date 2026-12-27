import type { RequestProgress } from "@/lib/irc/requests.ts";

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

/** How one officer's work on a request stands, such as `Done in 4 min 2 s`. */
export function progressLabel(officer: Officer, asked: number, now: number) {
  const { label, active, outcome, took } = officer;

  if (outcome === "completed" && took !== null)
    return `Done in ${formatDuration(took)}`;

  if (outcome === "failed" && took !== null)
    return `Failed after ${formatDuration(took)}`;

  if (isStale(officer, now)) return `${label}, not confirmed lately`;

  return active ? `${label} ${formatClock(now - asked)}` : label;
}

export const replyCount = (count: number) =>
  `${count} ${count === 1 ? "reply" : "replies"}`;
