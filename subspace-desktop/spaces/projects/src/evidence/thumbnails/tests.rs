use std::future::pending;

use gpui_kit::{Task, TestAppContext};
use serde_json::Value;
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::Key;
use crate::{
    evidence::{
        Filters,
        tests::{group, page, row},
    },
    view::tests::{Page, narrow},
};

#[gpui_kit::test]
fn a_slow_preview_leaves_two_slots_and_completion_admits_another_tile(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let (report, keys) = thumbnails(2);
    board.update(view, |board, cx| {
        board.evidence.seed_for_test(report);
        let thumbnails = &mut board.evidence.thumbnails;
        thumbnails.start(keys[0].clone(), || cx.spawn(async |_, _| pending().await));
        for key in &keys[1..3] {
            thumbnails.start(key.clone(), || Task::ready(()));
            assert!(thumbnails.requests.contains_key(key));
        }
        thumbnails.start(keys[3].clone(), || {
            panic!("four tile requests would exceed the limit")
        });
        assert!(!thumbnails.requests.contains_key(&keys[3]));
        assert_eq!(thumbnails.requests.remaining(), 0);

        thumbnails.requests.remove(&keys[1]);
        thumbnails.start(keys[3].clone(), || Task::ready(()));
        assert!(thumbnails.requests.contains_key(&keys[0]));
        assert!(thumbnails.requests.contains_key(&keys[3]));
    });
}

#[gpui_kit::test]
fn changing_filters_retires_preview_tasks_and_rejects_old_tiles(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let (report, keys) = thumbnails(2);
    let (new_report, new_keys) = thumbnails(3);
    board.update(view, |board, cx| {
        board.evidence.seed_for_test(report);
        board
            .evidence
            .thumbnails
            .start(keys[0].clone(), || cx.spawn(async |_, _| pending().await));
        board.filter_evidence(Filters::parse("none", "open").unwrap(), cx);
        let requests = &board.evidence.thumbnails.requests;
        assert!(!requests.contains_key(&keys[0]));
        assert_eq!(requests.remaining(), 3);

        board.evidence.seed_for_test(new_report);
        let thumbnails = &mut board.evidence.thumbnails;
        thumbnails.start(keys[1].clone(), || panic!("tile from the old results"));
        thumbnails.start(new_keys[0].clone(), || Task::ready(()));
        assert!(thumbnails.requests.contains_key(&new_keys[0]));
    });
}

fn thumbnails(
    issue: usize,
) -> (
    subspace_api_client::project_evidence::ProjectEvidence,
    Vec<Key>,
) {
    let report = page(group("all", Value::Null), vec![row(issue, "all", 4)]);
    let keys = report.items[0].evidence[0]
        .screenshots()
        .map(|media| Key::from_media(&media).unwrap())
        .collect();
    (report, keys)
}
