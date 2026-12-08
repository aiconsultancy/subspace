//! The counts beside the list: My issues on its navigator row, and hidden
//! sub-issues in the status bar, beside the toolbar’s action.

use std::sync::atomic::Ordering;

use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use serde_json::json;
use subspace_framework::client_test_support::Request;
use subspace_framework::dashboard::{ListDashboard as _, prefs};

use super::{click, parameters};
use crate::Issues;
use crate::model::{SubIssues, Tab};
use crate::tests::offline::{Offline, board_with_hub, offline, offline_with, settle_board};
use crate::tests::{has, label, labelled, listed, render, row_shown};
use subspace_issues_core::test_support::row;

/// The status bar's line for the board.
fn status(board: &Entity<Issues>, cx: &mut VisualTestContext) -> String {
    cx.update(|_, cx| board.read(cx).status_line(std::time::Instant::now()))
}

/// The count the navigator's My issues row shows.
fn my_issues_count(board: &Entity<Issues>, cx: &mut VisualTestContext) -> Option<String> {
    cx.update(|_, cx| {
        let board = board.read(cx);
        let current = crate::navigator::View::current(board.tab, board.activity.visible);
        crate::navigator::views(current, board.listing.my_issues_count())
            .into_iter()
            .next()
            .and_then(|entry| entry.count)
    })
}

#[gpui_kit::test]
fn real_hub_counts_show_in_the_navigator_the_switch_and_the_status_bar(cx: &mut TestAppContext) {
    let fixture = offline();
    let (board, cx) = board_with_hub(&fixture, cx);
    settle_board(&board, cx, |board| {
        board.listing.hidden_subissues_count().is_some()
            && board.listing.my_issues_count().is_some()
    });
    render(cx);
    assert_eq!(
        label(cx, "issues-sub-issues").as_deref(),
        Some("Show sub-issues"),
        "the switch names the action while the status bar gives the count"
    );
    assert!(status(&board, cx).ends_with(" · 12 sub-issues hidden"));
    assert!(has(cx, "issues-nav-view:my-issues"));
    assert_eq!(my_issues_count(&board, cx).as_deref(), Some("3"));
    click(cx, "issues-sub-issues");
    assert_eq!(
        cx.update(|_, cx| board.read(cx).sub_issues),
        crate::model::SubIssues::Nested
    );
    assert_eq!(
        label(cx, "issues-sub-issues").as_deref(),
        Some("Hide sub-issues")
    );
    assert!(!status(&board, cx).contains("sub-issues hidden"));
}

#[gpui_kit::test]
fn failed_counts_are_omitted_without_hiding_the_list(cx: &mut TestAppContext) {
    let fixture = offline();
    fixture.switches.fail_counts.store(true, Ordering::Relaxed);
    let (board, cx) = board_with_hub(&fixture, cx);
    settle_board(&board, cx, |board| {
        board.listing.content().is_some()
            && fixture
                .mock
                .requests()
                .iter()
                .filter(|read| read.path.contains("limitPerGroup=0"))
                .count()
                >= 2
    });
    render(cx);
    assert!(status(&board, cx).contains(" · 3 issues · "));
    assert!(labelled(cx, "My issues"));
    assert_eq!(my_issues_count(&board, cx), None, "no count to show");
    assert_eq!(
        label(cx, "issues-sub-issues").as_deref(),
        Some("Show sub-issues")
    );
    assert!(!status(&board, cx).contains("sub-issues hidden"));
}

#[gpui_kit::test]
fn changing_the_list_clears_old_counts_and_status_filters(cx: &mut TestAppContext) {
    let (board, cx) = listed(cx);
    board.update(cx, |board, cx| {
        subspace_issues_core::test_support::set_counts(&mut board.listing, Some(12), Some(8));
        board.filters.states = vec!["state-started".into()];
        board.set_tab(crate::model::Tab::Backlog, cx);
    });
    render(cx);
    assert!(labelled(cx, "My issues"));
    assert_eq!(
        label(cx, "issues-sub-issues").as_deref(),
        Some("Show sub-issues")
    );
    assert!(!parameters(&board, cx).iter().any(|(key, _)| key == "state"));
}

#[gpui_kit::test]
fn my_issues_count_shows_on_its_navigator_row(cx: &mut TestAppContext) {
    let (board, cx) = listed(cx);
    for count in [0, 1, 2] {
        board.update(cx, |board, cx| {
            let hidden = board.listing.hidden_subissues_count();
            subspace_issues_core::test_support::set_counts(&mut board.listing, hidden, Some(count));
            cx.notify();
        });
        render(cx);
        assert!(has(cx, "issues-nav-view:my-issues"));
        assert_eq!(
            my_issues_count(&board, cx),
            Some(count.to_string()),
            "{count}"
        );
    }
}

/// The personal list contains a matching child whose tracker is outside it.
/// The sidebar count spans projects and priorities, unlike the list count.
fn personal_subissues(request: &Request) -> Option<(u16, String)> {
    let path = &request.path;
    if !path.contains("/issues/groups") || !path.contains("assignee=me") {
        return None;
    }
    let count_only = path.contains("limitPerGroup=0");
    let global = path.contains("groupBy=stateType");
    let matches = !path.contains("parent=none") && path.contains("priority=2");
    let count = if global { 9 } else { u32::from(matches) };
    let items = if matches && !count_only {
        let mut child = row("3", "Owned fixture sub-issue");
        child["parentId"] = json!("tracker-outside-the-view");
        child["owner"] = json!({
            "userId": "fixture-me",
            "displayName": "Ada Fixture",
            "isFormerMember": false,
            "kind": "human",
        });
        vec![child]
    } else {
        Vec::new()
    };
    Some((
        200,
        json!({"groupBy":if global { "stateType" } else { "state" },"groups":[
            {"stateId":"state-started","stateType":"started","count":count,"items":items,"nextCursor":null}
        ]}).to_string(),
    ))
}

fn my_issues_with_hidden_matches<'a>(
    fixture: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    let (board, cx) = board_with_hub(fixture, cx);
    settle_board(&board, cx, |board| board.listing.content().is_some());
    board.update(cx, |board, cx| {
        board.filters.priorities = vec![2];
        board.set_tab(Tab::MyIssues, cx);
    });
    settle_board(&board, cx, |board| {
        board.listing.hidden_subissues_count() == Some(1)
    });
    (board, cx)
}

#[gpui_kit::test]
fn empty_my_issues_reveals_matching_children_with_the_current_filters(cx: &mut TestAppContext) {
    let fixture = offline_with(personal_subissues);
    let (board, cx) = my_issues_with_hidden_matches(&fixture, cx);
    render(cx);
    assert_eq!(my_issues_count(&board, cx).as_deref(), Some("9"));
    let (heading, hint) = board.read_with(cx, |board, _| board.empty_message());
    assert_eq!(heading.as_ref(), "1 matching sub-issue is hidden");
    assert_eq!(
        hint.as_ref(),
        "This view is set to show only top-level issues."
    );
    assert_eq!(
        label(cx, "issues-show-matching-subissues").as_deref(),
        Some("Show sub-issues"),
    );
    click(cx, "issues-show-matching-subissues");
    settle_board(&board, cx, |board| {
        board.issue(&crate::lines::issue_key("3")).is_some()
    });
    render(cx);
    assert!(!has(cx, "issues-show-matching-subissues"));
    assert!(row_shown(cx, &crate::lines::issue_key("3")));
    assert_eq!(
        board
            .read_with(cx, |_, cx| prefs::get(cx, "issues.subissues"))
            .as_deref(),
        Some("nested"),
    );
    assert!(board.read_with(cx, |board, _| {
        board.tab == Tab::MyIssues && board.sub_issues == SubIssues::Nested
    }));
    let query = parameters(&board, cx);
    assert!(query.contains(&("priority".into(), "2".into())));
    assert!(query.contains(&("project".into(), "SUB".into())));
    assert!(query.contains(&("includeOwned".into(), "true".into())));
    assert!(!query.iter().any(|(key, _)| key == "parent"));
}

#[gpui_kit::test]
fn a_new_filter_waits_for_its_own_hidden_count(cx: &mut TestAppContext) {
    use std::sync::{Mutex, mpsc};
    use std::time::Duration;

    let (release_count, wait_for_release) = mpsc::channel();
    let wait_for_release = Mutex::new(wait_for_release);
    let fixture = offline_with(move |request| {
        if request.path.contains("priority=3") && request.path.contains("limitPerGroup=0") {
            wait_for_release
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(5))
                .ok();
        }
        personal_subissues(request)
    });
    let (board, cx) = my_issues_with_hidden_matches(&fixture, cx);
    board.update(cx, |board, cx| {
        board.filters.priorities = vec![3];
        board.rescope(cx);
    });
    settle_board(&board, cx, |board| board.listing.issue_count() == Some(0));
    render(cx);
    assert!(!has(cx, "issues-show-matching-subissues"));

    release_count.send(()).unwrap();
    settle_board(&board, cx, |board| {
        board.listing.hidden_subissues_count() == Some(0)
    });
    render(cx);
    assert_eq!(my_issues_count(&board, cx).as_deref(), Some("9"));
    assert!(!has(cx, "issues-show-matching-subissues"));
}

#[gpui_kit::test]
fn hidden_count_only_offers_recovery_for_a_settled_list(cx: &mut TestAppContext) {
    use subspace_issues_core::listing::Failure;

    let (board, cx) = listed(cx);
    board.update(cx, |board, _| {
        let list = subspace_issues_core::test_support::list_snapshot(&board.listing, Vec::new());
        board.listing.apply_snapshot(list, "", |_| false, |_| None);
        assert_eq!(board.hidden_subissue_recovery(), None);

        let my_issues = board.listing.my_issues_count();
        subspace_issues_core::test_support::set_counts(&mut board.listing, Some(1), my_issues);
        assert_eq!(board.hidden_subissue_recovery(), Some(1));

        board.listing.start_read();
        assert_eq!(board.hidden_subissue_recovery(), None);

        board.listing.failed(Failure::Offline);
        assert_eq!(board.hidden_subissue_recovery(), None);
    });
}
