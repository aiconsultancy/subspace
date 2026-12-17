//! Search lists prefer identifiers and show matches in folded states.

mod fallback;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{AnyView, Context, Focusable as _, IntoElement, Render, TestAppContext, Window};
use subspace_framework::dashboard::{DashboardHandle, ListDashboard as _, secondary};

use super::{design_groups, listed, requests};
use crate::requests::Request;
use subspace_issues_core::listing::{More, PageRead};
use subspace_issues_core::test_support::issue;

struct FindView(AnyView);

impl Render for FindView {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        self.0.clone()
    }
}

#[gpui_kit::test]
fn find_uses_the_issue_list_search_and_matches_child_titles_on_the_tracker(
    cx: &mut TestAppContext,
) {
    use super::offline::{board_with_hub, offline, settle_board};
    use super::{has, label, press, render};

    let fixture = offline();
    let (board, cx) = board_with_hub(&fixture, cx);
    settle_board(&board, cx, |board| board.is_ready());
    cx.update(|window, cx| {
        let handle = DashboardHandle::from_entity(board.clone());
        window.replace_root(cx, |window, cx| FindView(handle.find_view(window, cx)));
        board.read(cx).focus.clone().focus(window, cx);
    });
    render(cx);
    press(cx, secondary!("f"));
    cx.update(|window, cx| assert!(board.read(cx).search.focus_handle(cx).is_focused(window)));
    assert!(!has(cx, "find-in-page-bar"));

    board.update(cx, |board, cx| board.open_detail("SUB-1".to_owned(), cx));
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .and_then(|open| open.detail())
            .is_some()
    });
    cx.update(|window, cx| board.read(cx).focus.clone().focus(window, cx));
    render(cx);
    press(cx, secondary!("f"));
    assert!(has(cx, "find-in-page-bar"));
    cx.update(|window, cx| window.input("fixture child", cx));
    render(cx);
    assert_eq!(
        label(cx, "find-match-count").as_deref(),
        Some("Match 1 of 1")
    );

    board.update(cx, |board, cx| board.close_detail(cx));
    render(cx);
    assert!(!has(cx, "find-in-page-bar"));
    cx.update(|window, cx| assert!(board.read(cx).search.focus_handle(cx).is_focused(window)));
}

#[gpui_kit::test]
fn an_exact_match_in_done_replaces_other_results_once_its_page_loads(cx: &mut TestAppContext) {
    let (board, cx) = listed(cx);
    let mut groups = design_groups();
    requests(&board, cx);
    board.update(cx, |board, cx| {
        board.query = "sub-131".into();
        super::show_groups(board, groups.clone(), cx);
        assert!(!board.list().is_folded("group:state-done"));
    });
    assert!(requests(&board, cx).contains(&Request::Group(PageRead {
        group: "state-done".into(),
        index: 2,
        list: None,
    })));
    let done = &mut groups[2];
    done.rows.push(issue(
        "SUB-131",
        "Exact issue",
        ("Done", "completed"),
        serde_json::json!({}),
    ));
    done.more = More::Available;
    board.update(cx, |board, cx| {
        super::show_groups(board, groups, cx);
        assert_eq!(board.listing.issue_count(), Some(1));
        assert_eq!(board.list().groups().len(), 1);
        assert_eq!(
            board.list().groups()[0].rows[0].title.as_ref(),
            "Exact issue"
        );
        assert_eq!(board.list().groups()[0].rows.len(), 1);
        assert!(!board.list().is_folded("group:state-done"));
    });
}

#[gpui_kit::test]
fn searching_opens_populated_groups_without_changing_list_preferences(cx: &mut TestAppContext) {
    let (board, cx) = listed(cx);
    let mut groups = design_groups();
    groups[2].total = Some(0);
    groups[2].more = More::None;
    board.update(cx, |board, cx| {
        board
            .layout
            .folds
            .record("state-started", groups[0].kind, true);
        board.query = "fixture words".into();
        super::show_groups(board, groups.clone(), cx);
        assert!(!board.list().is_folded("group:state-started"));
        assert!(board.list().is_folded("group:state-done"));
        assert_eq!(board.listing.issue_count(), Some(32));
        board.query.clear();
        super::show_groups(board, groups, cx);
        assert!(board.list().is_folded("group:state-started"));
    });
}

#[gpui_kit::test]
fn identifier_search_checks_later_pages_once_while_text_search_keeps_normal_paging(
    cx: &mut TestAppContext,
) {
    let (board, cx) = listed(cx);
    let mut groups = design_groups();
    groups[2].total = Some(0);
    groups[2].more = More::None;
    requests(&board, cx);
    board.update(cx, |board, cx| {
        board.query = "reference words".into();
        super::show_groups(board, groups.clone(), cx);
    });
    assert!(requests(&board, cx).is_empty());
    board.update(cx, |board, cx| {
        board.query = "sub-131".into();
        super::show_groups(board, groups.clone(), cx);
    });
    assert_eq!(
        requests(&board, cx),
        [Request::More(PageRead {
            group: "state-todo".into(),
            index: 1,
            list: None,
        })]
    );
    board.update(cx, |board, cx| super::show_groups(board, groups, cx));
    assert!(
        requests(&board, cx).is_empty(),
        "the earlier page made no progress"
    );
}
