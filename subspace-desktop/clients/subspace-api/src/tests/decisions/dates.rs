//! The day a decision shows.
use chrono::{Local, NaiveDate, TimeZone as _};
use serde_json::{Value, json};

use super::{detail, row};
use crate::model::{DecisionDetail, DecisionListItem};

#[test]
fn unset_and_invalid_dates_are_not_shown_as_real_dates() {
    for date in ["0001-01-01", "not-a-date", "2026-02-30", ""] {
        let mut value = row();
        value["decidedOn"] = json!(date);
        let decoded: DecisionListItem = serde_json::from_value(value).unwrap();
        assert_eq!(decoded.decision_day(), None);
    }
}

#[test]
fn an_answer_dates_the_decision_and_one_logged_afterwards_keeps_its_date() {
    let dated = |answered: Value| {
        let mut value = detail();
        value["answeredAt"] = answered;
        let decoded: DecisionDetail = serde_json::from_value(value).unwrap();
        decoded.decision_day()
    };
    let answered = Local.with_ymd_and_hms(2026, 12, 27, 0, 30, 0).unwrap();
    assert_eq!(
        dated(json!(answered.to_utc().to_rfc3339())),
        NaiveDate::from_ymd_opt(2026, 12, 27)
    );
    assert_eq!(dated(Value::Null), NaiveDate::from_ymd_opt(2026, 11, 17));
    assert_eq!(
        dated(json!("not-a-time")),
        NaiveDate::from_ymd_opt(2026, 11, 17)
    );
}
