use serde_json::Value;
use subspace_api_client::project_evidence::ProjectEvidenceRead::{Page, StaleCursor};

use super::{Read, ReadResult};
use crate::evidence::tests::{group, page, read_ready, row};

#[test]
fn refresh_restarts_once_on_a_stale_cursor_and_keeps_the_new_consistent_prefix() {
    let mut first = page(group("a", Value::Null), vec![row(2, "a", 0)]);
    first.next_cursor = Some("old-second".into());

    let mut fresh = page(group("c", Value::Null), vec![row(3, "c", 0)]);
    fresh.summary.entries = 9;
    fresh.next_cursor = Some("new-second".into());
    let mut second = fresh.clone();
    second.items = page(group("c", Value::Null), vec![row(4, "c", 0)]).items;
    second.next_cursor = Some("new-third".into());
    let mut requests = Vec::new();
    let mut replies = [
        Page(first),
        StaleCursor,
        Page(fresh),
        Page(second),
        StaleCursor,
    ]
    .into_iter();
    let result = read_ready(Read::Refresh(3), false, |cursor| {
        requests.push(cursor);
        Ok(replies.next().expect("only one restart"))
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
