use serde_json::Value;

use super::{Read, ReadResult, Snapshot};
use crate::evidence::tests::{group, page, row};

#[test]
fn refresh_rejects_a_changed_directory_on_a_later_page() {
    let mut first = page(group("a", Value::Null), vec![row(2, "a", 0)]);
    first
        .groups
        .extend(page(group("b", Value::Null), Vec::new()).groups);
    first.next_cursor = Some("second".into());
    let mut second = first.clone();
    second.groups.swap(0, 1);
    second.next_cursor = Some("third".into());
    let snapshot = Snapshot::from(&first);
    let mut requests = Vec::new();
    let mut replies = [first, second].into_iter();
    let result = Read::Refresh(3).read_with(Some(snapshot), |cursor| {
        requests.push(cursor);
        Ok(Some(replies.next().expect("drift stops the refresh")))
    });
    assert!(matches!(result, Ok(ReadResult::Restart)));
    assert_eq!(requests, [None, Some("second".into())]);
}
