use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use serde_json::Value;
use subspace_api_client::{Client, Error};
use subspace_framework::{client_test_support::Mock, dashboard::icon_button::IconButtonSize};

use super::{
    Availability, Filters, Read, assert_visible, complete, finish_pages, group, hold_read, page,
    row,
};
use crate::{
    Tab,
    view::tests::{Page, narrow, settle},
};

#[test]
fn project_evidence_requests_twenty_issues_per_page() {
    let mock = Mock::new(|_| (501, String::new()));
    let client = Client::loopback(&mock.base_url(), None).unwrap();
    let query = Filters::default().query(None);
    assert!(client.project_evidence("TST", &query).unwrap().is_none());
    assert_eq!(
        mock.requests()[0].path,
        "/v1/projects/TST/evidence?limit=20&groupBy=tracker&state=all&addedBy=anyone"
    );
}

#[gpui_kit::test]
fn the_page_shows_loading_error_and_empty_then_hides_when_unsupported(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.evidence.pages = None;
        cx.notify();
    });
    assert_visible("project-evidence-loading", view);
    board.update(view, |board, cx| {
        complete(
            board,
            Read::Refresh(1),
            Err(subspace_api_client::Error::Network),
            cx,
        )
    });
    assert_visible("project-evidence-error", view);
    board.update(view, |board, cx| {
        board
            .evidence
            .seed_for_test(page(group("all", Value::Null), Vec::new()));
        cx.notify();
    });
    assert_visible("project-evidence-empty", view);
    board.update(view, |board, cx| {
        complete(board, Read::Refresh(1), Ok(None), cx)
    });
    settle(view);
    view.update(|window, cx| {
        assert!(board.read(cx).tab == Tab::Overview);
        assert!(board.read(cx).evidence.availability == Availability::Unsupported);
        assert!(window.try_find("Project evidence").is_none());
        assert!(window.try_find("inspector-fact:With evidence").is_none());
        assert!(window.try_find("project-evidence-error").is_none());
    });
}

#[gpui_kit::test]
fn a_failed_continuation_keeps_rows_and_retries_the_same_cursor(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let mut first = page(group("first", Value::Null), vec![row(2, "first", 0)]);
    first.next_cursor = Some("second".into());
    let read = Read::More("second".into());
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.evidence.seed_for_test(first);
        complete(
            board,
            read.clone(),
            Err(subspace_api_client::Error::Network),
            cx,
        );
    });
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-row:TST-2").is_some());
        assert!(window.try_find("project-evidence-error").is_some());
        window.click("project-evidence-retry", cx);
        board.update(cx, |board, cx| {
            assert_eq!(
                board.evidence.pending.as_ref().map(|p| &p.read),
                Some(&read)
            );
            finish_pages(
                board,
                [page(group("first", Value::Null), vec![row(3, "first", 0)])],
                cx,
            );
        });
    });
    assert_visible("project-evidence-row:TST-2", view);
    assert_visible("project-evidence-row:TST-3", view);
    view.update(|window, _| assert!(window.try_find("project-evidence-retry").is_none()));
}

#[gpui_kit::test]
fn a_first_page_with_an_unknown_group_shows_an_invalid_response(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.evidence.pages = None;
        let invalid = page(
            group("all", Value::Null),
            vec![row(2, "all", 0), row(3, "missing", 0)],
        );
        complete(board, Read::Refresh(1), Ok(Some(invalid)), cx);
    });
    assert_visible("project-evidence-error", view);
    view.update(|window, cx| {
        let evidence = &board.read(cx).evidence;
        assert!(matches!(evidence.error, Some((_, Error::InvalidResponse))));
        assert!(evidence.report().is_none());
        assert!(window.try_find("project-evidence-row:TST-2").is_none());
    });
}

#[gpui_kit::test]
fn a_changed_continuation_restarts_without_hiding_rows_and_drops_the_old_group(
    cx: &mut TestAppContext,
) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let mut first = page(group("old", Value::Null), vec![row(2, "old", 0)]);
    first.next_cursor = Some("second".into());
    let mut changed = first.clone();
    changed.summary.entries += 1;
    changed.next_cursor = None;
    let mut reloaded = page(group("new", Value::Null), vec![row(3, "new", 0)]);
    reloaded.summary.entries += 2;
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.evidence.seed_for_test(first);
        complete(board, Read::More("second".into()), Ok(Some(changed)), cx);
        assert_eq!(
            board.evidence.pending.as_ref().map(|p| &p.read),
            Some(&Read::First)
        );
        hold_read(board, Read::First, cx);
    });
    assert_visible("project-evidence-group:old", view);
    view.update(|window, _| assert!(window.try_find("project-evidence-loading").is_none()));
    board.update(view, |board, cx| {
        board.finish_evidence(Err(subspace_api_client::Error::Network), cx);
    });
    assert_visible("project-evidence-group:old", view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-more").is_none());
        window.click("project-evidence-retry", cx);
        board.read_with(cx, |board, _| {
            assert_eq!(
                board.evidence.pending.as_ref().map(|p| &p.read),
                Some(&Read::First)
            );
        });
    });
    board.update(view, |board, cx| finish_pages(board, [reloaded], cx));
    assert_visible("project-evidence-group:new", view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-group:old").is_none());
        assert!(window.try_find("project-evidence-row:TST-2").is_none());
        assert!(board.read(cx).evidence.pending.is_none());
        assert_eq!(board.read(cx).evidence_summary().unwrap().entries, 3);
    });
}

#[gpui_kit::test]
fn an_issue_crossing_the_cursor_renders_once_in_its_latest_group(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let mut first = page(group("old", Value::Null), vec![row(2, "old", 0)]);
    first
        .groups
        .extend(page(group("new", Value::Null), Vec::new()).groups);
    first.next_cursor = Some("second".into());
    let mut second = first.clone();
    second.items = page(group("new", Value::Null), vec![row(2, "new", 0)]).items;
    second.next_cursor = None;
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.evidence.seed_for_test(first);
        complete(board, Read::More("second".into()), Ok(Some(second)), cx);
    });
    assert_visible("project-evidence-row:TST-2", view);
    assert_visible("project-evidence-group:new", view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-group:old").is_none());
        let report = board.read(cx).evidence.report().unwrap();
        assert_eq!(report.items.len(), 1);
        assert_eq!(report.items[0].group_key, "new");
    });
}

#[gpui_kit::test]
fn a_missing_project_shows_the_error_and_keeps_project_evidence_available(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        complete(
            board,
            Read::Refresh(1),
            Err(subspace_api_client::Error::NotFound),
            cx,
        );
    });
    assert_visible("project-evidence-error", view);
    view.update(|window, cx| {
        assert!(board.read(cx).tab == Tab::Evidence);
        assert!(board.read(cx).evidence.visible());
        window.click("project-evidence-retry", cx);
        assert!(board.read(cx).evidence.pending.is_some());
    });
}
