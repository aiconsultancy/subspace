use serde_json::Value;
use subspace_api_client::project_evidence::ProjectEvidenceRead::{self, Page, StaleCursor};

use super::{Pages, Read, ReadResult};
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
    let (pages, requests) = refresh_prefix(
        3,
        [
            Page(first),
            StaleCursor,
            Page(fresh),
            Page(second),
            StaleCursor,
        ],
    );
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
fn refresh_restarts_only_once_when_the_group_directory_changes_between_pages() {
    let mut first = page(group("old", Value::Null), vec![row(2, "old", 0)]);
    first.next_cursor = Some("second".into());
    let second = page(group("new", Value::Null), vec![row(3, "new", 0)]);
    assert!(first.valid_rows() && second.valid_rows());
    let (pages, requests) = refresh_prefix(
        2,
        [
            Page(first.clone()),
            Page(second.clone()),
            Page(first),
            Page(second),
        ],
    );
    assert_eq!(
        requests,
        [None, Some("second".into()), None, Some("second".into())]
    );
    assert!(pages.report.valid_rows());
    assert_eq!(pages.page_count(), 1);
    assert_eq!(pages.report.items[0].identifier, "TST-2");
    assert_eq!(pages.report.next_cursor.as_deref(), Some("second"));
}

fn refresh_prefix(
    depth: usize,
    replies: impl IntoIterator<Item = ProjectEvidenceRead>,
) -> (Pages, Vec<Option<String>>) {
    let mut replies = replies.into_iter();
    let mut requests = Vec::new();
    let result = read_ready(Read::Refresh(depth), false, |cursor| {
        requests.push(cursor);
        Ok(replies.next().expect("only one restart"))
    });
    let Ok(ReadResult::Loaded(pages)) = result else {
        panic!("expected a consistent prefix");
    };
    (pages, requests)
}
