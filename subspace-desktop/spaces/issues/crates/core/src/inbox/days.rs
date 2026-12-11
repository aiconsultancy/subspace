//! The days the Inbox groups notifications by, in the reader's time zone:
//! today, yesterday, earlier this week (weeks start on Monday), last week,
//! and anything older. Each notification takes the zone's offset at its
//! own time, so one from before a daylight-saving change keeps its hour
//! and its day after it. The zone is `now`'s: `Local` in the app.

use std::collections::BTreeSet;
use std::ops::Range;

use chrono::{DateTime, Datelike as _, Days, NaiveDate, TimeZone, Utc};

const DAYS_PER_WEEK: u64 = 7;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Day {
    Today,
    Yesterday,
    EarlierThisWeek,
    LastWeek,
    Earlier,
}

impl Day {
    // qual:allow(dry, repeated_matches) reason: "This enum has one mapping of its own; rustqual groups unrelated enums only because their variant matches share one shape."
    pub fn label(self) -> &'static str {
        match self {
            Self::Today => "Today",
            Self::Yesterday => "Yesterday",
            Self::EarlierThisWeek => "Earlier this week",
            Self::LastWeek => "Last week",
            Self::Earlier => "Earlier",
        }
    }

    /// The day `at` falls on in `now`'s zone, seen at `now`. A time ahead of
    /// the clock counts as today.
    pub fn of<Tz: TimeZone>(at: DateTime<Utc>, now: &DateTime<Tz>) -> Self {
        let today = now.date_naive();
        let date = at.with_timezone(&now.timezone()).date_naive().min(today);
        let monday = week_start(today);
        if date == today {
            Self::Today
        } else if today.checked_sub_days(Days::new(1)) == Some(date) {
            Self::Yesterday
        } else if date >= monday {
            Self::EarlierThisWeek
        } else if monday
            .checked_sub_days(Days::new(DAYS_PER_WEEK))
            .is_some_and(|last| date >= last)
        {
            Self::LastWeek
        } else {
            Self::Earlier
        }
    }
}

/// A row's time: the clock for today and yesterday, whose headings name
/// the day, else the date, such as "28 Nov".
pub fn time_label<Tz: TimeZone>(at: DateTime<Utc>, now: &DateTime<Tz>) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let local = at.with_timezone(&now.timezone());
    match Day::of(at, now) {
        Day::Today | Day::Yesterday => local.format("%H:%M").to_string(),
        _ => local.format("%-d %b").to_string(),
    }
}

/// A notification's full time for the inspector, such as "Today at 14:51"
/// or "Wed 9 Dec at 14:12".
pub fn long_time<Tz: TimeZone>(at: DateTime<Utc>, now: &DateTime<Tz>) -> String
where
    Tz::Offset: std::fmt::Display,
{
    let local = at.with_timezone(&now.timezone());
    let clock = local.format("%H:%M");
    match Day::of(at, now) {
        Day::Today => format!("Today at {clock}"),
        Day::Yesterday => format!("Yesterday at {clock}"),
        _ => format!("{} at {clock}", local.format("%a %-d %b")),
    }
}

fn week_start(date: NaiveDate) -> NaiveDate {
    let back = u64::from(date.weekday().num_days_from_monday());
    date.checked_sub_days(Days::new(back)).unwrap_or(date)
}

/// One line of the Inbox list: a day's heading with how many rows it
/// holds, or the row at an index of the listed notifications.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Line {
    Day { day: Day, count: usize },
    Row(usize),
}

/// The list's lines for rows sorted newest first: each day's heading, then
/// its rows unless the day is folded.
pub fn lines<Tz: TimeZone>(
    times: &[DateTime<Utc>],
    folded: &BTreeSet<Day>,
    now: &DateTime<Tz>,
) -> Vec<Line> {
    day_runs(times, now)
        .into_iter()
        .flat_map(|(day, rows)| {
            let heading = Line::Day {
                day,
                count: rows.len(),
            };
            let shown = if folded.contains(&day) { 0..0 } else { rows };
            std::iter::once(heading).chain(shown.map(Line::Row))
        })
        .collect()
}

/// The runs of rows on one day, in order.
fn day_runs<Tz: TimeZone>(times: &[DateTime<Utc>], now: &DateTime<Tz>) -> Vec<(Day, Range<usize>)> {
    let mut runs: Vec<(Day, Range<usize>)> = Vec::new();
    for (index, at) in times.iter().enumerate() {
        let day = Day::of(*at, now);
        match runs.last_mut() {
            Some((last, range)) if *last == day => range.end = index + 1,
            _ => runs.push((day, index..index + 1)),
        }
    }
    runs
}
