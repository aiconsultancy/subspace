use serde_json::Value;

use super::{Read, ReadResult};
use crate::evidence::tests::{group, page, read_ready, row};

#[test]
fn refresh_restarts_once_and_keeps_the_new_consistent_prefix() {
    let mut first = page(group("a", Value::Null), vec![row(2, "a", 0)]);
    first
        .groups
        .extend(page(group("b", Value::Null), Vec::new()).groups);
    first.next_cursor = Some("old-second".into());
    let mut reordered = first.clone();
    reordered.groups.swap(0, 1);

    let mut fresh = page(group("c", Value::Null), vec![row(3, "c", 0)]);
    fresh.summary.entries = 9;
    fresh.next_cursor = Some("new-second".into());
    let mut second = fresh.clone();
    second.items = page(group("c", Value::Null), vec![row(4, "c", 0)]).items;
    second.next_cursor = Some("new-third".into());
    let mut stale = second.clone();
    stale.summary.entries += 1;
    stale.next_cursor = None;

    let mut requests = Vec::new();
    let mut replies = [first, reordered, fresh, second, stale].into_iter();
    let result = read_ready(Read::Refresh(3), None, false, |cursor| {
        requests.push(cursor);
        Ok(Some(replies.next().expect("only one restart")))
    });
    let Ok(ReadResult::Loaded(pages)) = result else {
        panic!("expected a consistent prefix");
    };
    assert_eq!(
        requests,
        [
            None,
            Some("old-second".into()),
            None,
            Some("new-second".into()),
            Some("new-third".into())
        ]
    );
    assert_eq!(pages.page_count(), 2);
    assert_eq!(
        pages
            .report
            .items
            .iter()
            .map(|row| row.identifier.as_str())
            .collect::<Vec<_>>(),
        ["TST-3", "TST-4"]
    );
    assert_eq!(pages.report.groups[0].key, "c");
    assert_eq!(pages.report.summary.entries, 9);
    assert_eq!(pages.report.next_cursor.as_deref(), Some("new-third"));
}

#[test]
fn refresh_rejects_an_unknown_group_even_when_the_directory_changes() {
    let mut first = page(group("all", Value::Null), vec![row(2, "all", 0)]);
    first.next_cursor = Some("second".into());
    let invalid = page(group("new", Value::Null), vec![row(3, "missing", 0)]);
    let mut replies = [first, invalid].into_iter();
    let result = read_ready(Read::Refresh(2), None, false, |_| {
        Ok(Some(replies.next().expect("malformed pages stop the read")))
    });
    assert!(matches!(
        result,
        Err(subspace_api_client::Error::InvalidResponse)
    ));
}
