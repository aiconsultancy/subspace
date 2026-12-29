use gpui_kit::TestAppContext;
use gpui_kit::test::TestWindowExt as _;
use serde_json::json;
use subspace_framework::client_test_support::Request;
use subspace_issues_core::test_support::row;

use crate::{
    model::{SubIssues, Tab},
    tests::offline::{offline_with, settle_board},
};

use super::{open, results, search, search_read};

#[gpui_kit::test]
fn tracker_search_offers_hidden_children_alongside_visible_matches(cx: &mut TestAppContext) {
    show_tracked_matches(cx, SubIssues::Hidden);
}

#[gpui_kit::test]
fn tracker_search_offers_filtered_children_with_nesting_already_on(cx: &mut TestAppContext) {
    show_tracked_matches(cx, SubIssues::Nested);
}

fn tracked_matches(request: &Request) -> Option<(u16, String)> {
    if !search_read(request) {
        return None;
    }
    let path = &request.path;
    let roots = path.contains("parent=none");
    let trackers = path.contains("type=tracker");
    if path.contains("limitPerGroup=0") {
        let count = match (roots, path.contains("type=issue")) {
            (true, true) => 1,
            (false, true) | (true, false) => 2,
            (false, false) => 4,
        };
        return Some(results(Vec::new(), count));
    }
    let mut tracker = row("4", "Matching tracker");
    tracker["type"] = json!("tracker");
    let mut child = row("5", "Matching child of SUB-4");
    child["parentId"] = json!("4");
    let mut child_tracker = row("7", "Matching child tracker");
    child_tracker["parentId"] = json!("4");
    child_tracker["type"] = json!("tracker");
    Some(match (trackers, roots) {
        (true, true) => results(vec![tracker], 1),
        (true, false) => results(vec![tracker, child_tracker], 2),
        _ => results(
            vec![tracker, row("6", "Matching root"), child, child_tracker],
            4,
        ),
    })
}

fn show_tracked_matches(cx: &mut TestAppContext, initial_mode: SubIssues) {
    let offline = offline_with(tracked_matches);
    let (board, cx) = open(&offline, cx);
    board.update(cx, |board, _| {
        board.sub_issues = initial_mode;
        board.filters.kind = Some("tracker".into());
        board.filters.priorities = vec![2];
    });
    search(&board, cx, "matching");
    let hidden = if initial_mode == SubIssues::Nested {
        1
    } else {
        2
    };
    settle_board(&board, cx, |board| {
        board.hidden_subissue_recovery() == Some(hidden)
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find("issues-show-matching-subissues").visible());
        assert!(window.find("issues-sub-issues").visible());
        crate::tests::click_id(window, "issues-show-matching-subissues", cx);
    });
    settle_board(&board, cx, |board| board.issue("issue:5").is_some());
    board.read_with(cx, |board, _| {
        assert_eq!(board.sub_issues, SubIssues::Nested);
        assert_eq!(board.tab, Tab::Active);
        assert_eq!(board.query, "matching");
        assert_eq!(board.filters.kind, None);
        assert_eq!(board.filters.priorities, [2]);
    });
}

#[gpui_kit::test]
fn an_exact_issue_id_does_not_offer_child_text_matches(cx: &mut TestAppContext) {
    let offline = offline_with(tracked_matches);
    let (board, cx) = open(&offline, cx);
    board.update(cx, |board, _| board.filters.kind = Some("tracker".into()));
    search(&board, cx, "sub-4");
    settle_board(&board, cx, |board| {
        board.issue("issue:4").is_some() && board.listing.hidden_subissues_count() == Some(2)
    });
    assert!(board.read_with(cx, |board, _| board.hidden_subissue_recovery().is_none()));
}
