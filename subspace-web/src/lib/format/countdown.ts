/** Time left, in words, for an invite's countdown. */
const minute = 60;
const hour = 60 * minute;

/**
 * "23 h 59 min", "14 min 05 s", "9 s", from milliseconds; "0 s" once the
 * time is up. Seconds show only within the last hour.
 */
export function formatRemaining(milliseconds: number) {
  const total = Math.max(0, Math.ceil(milliseconds / 1000));
  const hours = Math.floor(total / hour);
  const minutes = Math.floor((total % hour) / minute);
  const seconds = total % minute;

  if (hours > 0) return `${hours} h ${String(minutes).padStart(2, "0")} min`;

  if (minutes > 0)
    return `${minutes} min ${String(seconds).padStart(2, "0")} s`;

  return `${seconds} s`;
}
