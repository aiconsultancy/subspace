use serde_json::{Value, json};

use super::merge_pages;
use crate::evidence::tests::{group, page, row};

#[test]
fn merge_inserts_new_groups_in_api_order_and_updates_totals_and_cursor() {
    let a = group("a", Value::Null);
    let b = group("b", Value::Null);
    let c = group("c", Value::Null);
    let d = group("d", Value::Null);
    let e = group("e", Value::Null);
    let mut before = page(a, vec![row(2, "a", 0), row(3, "d", 0)]);
    before.groups.extend(page(d.clone(), Vec::new()).groups);
    let mut next = page(b, vec![row(2, "a", 0), row(4, "b", 0), row(4, "b", 0)]);
    for group in [c, d, e] {
        next.groups.extend(page(group, Vec::new()).groups);
    }
    next.groups[2].issues_total = 24;
    next.summary.entries = 19;
    next.next_cursor = Some("third".into());

    let merged = merge_pages(before, next);
    assert_eq!(
        merged
            .groups
            .iter()
            .map(|g| g.key.as_str())
            .collect::<Vec<_>>(),
        ["a", "b", "c", "d", "e"]
    );
    assert_eq!(
        merged
            .items
            .iter()
            .map(|r| r.group_key.as_str())
            .collect::<Vec<_>>(),
        ["a", "d", "b"]
    );
    assert_eq!(merged.groups[3].issues_total, 24);
    assert_eq!(merged.summary.entries, 19);
    assert_eq!(merged.next_cursor.as_deref(), Some("third"));
}

#[test]
fn merge_preserves_known_order_and_appends_groups_without_a_successor() {
    let mut first = page(group("a", Value::Null), Vec::new());
    first
        .groups
        .extend(page(group("b", Value::Null), Vec::new()).groups);
    let directory = ["b", "a", "c", "d"].map(|key| group(key, Value::Null));
    let next = serde_json::from_value(json!({
        "summary": {"issuesWithEvidence":0, "entries":0, "completedWithoutEvidence":0},
        "groups": directory,
        "items": [], "nextCursor": null
    }))
    .unwrap();
    let merged = merge_pages(first, next);
    assert_eq!(
        merged
            .groups
            .iter()
            .map(|g| g.key.as_str())
            .collect::<Vec<_>>(),
        ["a", "b", "c", "d"]
    );
    assert!(merged.next_cursor.is_none());
}
