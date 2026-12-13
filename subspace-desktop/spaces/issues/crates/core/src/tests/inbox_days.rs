//! Day groups and times across a daylight-saving change: each notification
//! takes the zone's offset at its own time, not the offset of now.

use chrono::{DateTime, FixedOffset, MappedLocalTime, NaiveDate, NaiveDateTime, TimeZone};

use super::tests::at;
use super::{Day, Line, lines, long_time, time_label};

/// A zone an hour ahead of UTC until its clocks go back an hour at 01:00
/// UTC on Sunday 25 October 2026, and at UTC from then on.
#[derive(Debug, Clone, Copy)]
struct ClocksGoBack;

impl ClocksGoBack {
    fn offset_at(utc: &NaiveDateTime) -> FixedOffset {
        let change = NaiveDate::from_ymd_opt(2026, 10, 25)
            .and_then(|day| day.and_hms_opt(1, 0, 0))
            .unwrap();
        let hours = if *utc < change { 1 } else { 0 };
        FixedOffset::east_opt(hours * 3600).unwrap()
    }
}

impl TimeZone for ClocksGoBack {
    type Offset = FixedOffset;

    fn from_offset(_: &FixedOffset) -> Self {
        Self
    }

    fn offset_from_local_date(&self, local: &NaiveDate) -> MappedLocalTime<FixedOffset> {
        self.offset_from_local_datetime(&local.and_hms_opt(12, 0, 0).unwrap())
    }

    /// Good for the local times the test names, none near the change.
    fn offset_from_local_datetime(&self, local: &NaiveDateTime) -> MappedLocalTime<FixedOffset> {
        MappedLocalTime::Single(Self::offset_at(local))
    }

    fn offset_from_utc_date(&self, utc: &NaiveDate) -> FixedOffset {
        Self::offset_at(&utc.and_hms_opt(0, 0, 0).unwrap())
    }

    fn offset_from_utc_datetime(&self, utc: &NaiveDateTime) -> FixedOffset {
        Self::offset_at(utc)
    }
}

/// Monday 26 October 2026, 09:00, the day after the clocks went back.
fn monday() -> DateTime<ClocksGoBack> {
    ClocksGoBack.from_utc_datetime(&at("2026-10-26T09:00:00Z").naive_utc())
}

#[test]
fn a_notification_from_before_the_clocks_went_back_keeps_its_hour_and_day() {
    let now = monday();
    // 00:30 on Sunday here, though 23:30 on Saturday at today's offset.
    let sunday = at("2026-10-24T23:30:00Z");
    assert_eq!(Day::of(sunday, &now), Day::Yesterday);
    assert_eq!(time_label(sunday, &now), "00:30");
    assert_eq!(long_time(sunday, &now), "Yesterday at 00:30");
    let saturday = at("2026-10-24T12:00:00Z");
    assert_eq!(long_time(saturday, &now), "Sat 24 Oct at 13:00");
    let today = at("2026-10-26T08:15:00Z");
    assert_eq!(long_time(today, &now), "Today at 08:15");
    let heading = |day, count| Line::Day { day, count };
    assert_eq!(
        lines(&[today, sunday, saturday], &Default::default(), &now),
        [
            heading(Day::Today, 1),
            Line::Row(0),
            heading(Day::Yesterday, 1),
            Line::Row(1),
            heading(Day::LastWeek, 1),
            Line::Row(2),
        ]
    );
}
