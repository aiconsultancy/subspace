//! Elapsed time and duration formatting for IRC request statuses.

use chrono::TimeDelta;

/// Seconds in a minute and an hour, for the clock and durations.
const MINUTE: i64 = 60;
const HOUR: i64 = 60 * MINUTE;

/// A finished request's duration, coarse as the line is quiet: `35 s`,
/// `42 m`, or `2 h 5 m`.
pub(crate) fn duration(took: TimeDelta) -> String {
    let seconds = took.num_seconds().max(0);
    match seconds {
        0..MINUTE => format!("{seconds} s"),
        MINUTE..HOUR => format!("{} m", seconds / MINUTE),
        _ => format!("{} h {} m", seconds / HOUR, seconds % HOUR / MINUTE),
    }
}

/// A running request's clock since it was sent: `0:35`, `12:04`, or
/// `1:02:03` past an hour.
pub(crate) fn clock(elapsed: TimeDelta) -> String {
    let seconds = elapsed.num_seconds().max(0);
    let (hours, minutes, rest) = (seconds / HOUR, seconds % HOUR / MINUTE, seconds % MINUTE);
    if hours > 0 {
        format!("{hours}:{minutes:02}:{rest:02}")
    } else {
        format!("{minutes}:{rest:02}")
    }
}
