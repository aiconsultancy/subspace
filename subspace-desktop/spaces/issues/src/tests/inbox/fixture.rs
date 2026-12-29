//! Notification rows for the Inbox interaction tests.

use chrono::{Duration, Local, Timelike as _};
use serde_json::{Value, json};

use super::notification;

fn age(available: i64, index: usize) -> i64 {
    let rank = index as i64 + 1;
    (rank * 300).min(available * rank / 4)
}

pub(super) fn notifications() -> Value {
    let grace = ("user-grace", "human");
    let orbit = ("user-orbit", "agent");
    let mut items = vec![
        notification("n-1", "mentioned", grace, 5, json!({"issueId": "issue-1"})),
        notification(
            "n-2",
            "issueCommentAdded",
            orbit,
            10,
            json!({"issueId": "issue-1"}),
        ),
        notification(
            "n-3",
            "decisionCommentAdded",
            grace,
            15,
            json!({"decisionId": "decision-1"}),
        ),
    ];
    // Keep every row on the current local day, including just after midnight.
    let now = Local::now();
    let available = i64::from(now.time().num_seconds_from_midnight());
    for (index, item) in items.iter_mut().enumerate() {
        item["createdAt"] = json!((now - Duration::seconds(age(available, index))).to_rfc3339());
    }
    json!({"items": items, "nextCursor": null})
}

#[test]
fn ages_stay_within_today_and_keep_the_usual_spacing() {
    assert_eq!([age(0, 0), age(0, 1), age(0, 2)], [0, 0, 0]);
    assert_eq!([age(60, 0), age(60, 1), age(60, 2)], [15, 30, 45]);
    assert_eq!([age(3600, 0), age(3600, 1), age(3600, 2)], [300, 600, 900]);
}
