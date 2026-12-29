use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use serde_json::Value;
use subspace_api_client::{Client, project_evidence::ProjectEvidenceRead};
use subspace_framework::{client_test_support::Mock, dashboard::icon_button::IconButtonSize};

use super::{
    Availability, Filters, Read, assert_visible, complete, finish_pages, group, hold_read, page,
    row,
};
use crate::view::tests::click_and_draw;
use crate::view::tests::wide_no_frame;
use crate::{
    ProjectSection,
    view::tests::{Page, settle, writable_record},
};

#[test]
fn project_evidence_requests_ten_issues_per_page() {
    let mock = Mock::new(|_| (501, String::new()));
    let client = Client::loopback(mock.base_url(), None).unwrap();
    let query = Filters::default().query(None);
    assert!(matches!(
        client.project_evidence("TST", &query),
        Ok(ProjectEvidenceRead::Unsupported)
    ));
    assert_eq!(
        mock.requests()[0].path,
        "/v1/projects/TST/evidence?limit=10&groupBy=tracker&state=all&addedBy=anyone"
    );
}

#[gpui_kit::test]
fn the_page_shows_loading_error_and_empty_then_hides_when_unsupported(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.projects = Some(Ok(vec![writable_record().project]));
        board.section = ProjectSection::Evidence;
        board.evidence.pages = None;
        cx.notify();
    });
    assert_visible("project-evidence-loading", view);
    assert_visible("project-section:evidence", view);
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
        complete(
            board,
            Read::Refresh(1),
            Ok(ProjectEvidenceRead::Unsupported),
            cx,
        )
    });
    settle(view);
    view.update(|window, cx| {
        assert!(board.read(cx).section == ProjectSection::Overview);
        assert!(board.read(cx).evidence.availability == Availability::Unsupported);
        assert!(window.try_find("project-section:overview").is_some());
        assert!(window.try_find("project-section:evidence").is_none());
        assert!(window.try_find("inspector-fact:With evidence").is_none());
        assert!(window.try_find("project-evidence-error").is_none());
    });
}

#[gpui_kit::test]
fn a_failed_continuation_keeps_rows_and_retries_the_same_cursor(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let mut first = page(group("first", Value::Null), vec![row(2, "first", 0)]);
    first.next_cursor = Some("second".into());
    let read = Read::More("second".into());
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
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
        click_and_draw(window, "project-evidence-retry", cx);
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
fn a_stale_continuation_restarts_without_hiding_rows_and_replaces_the_report(
    cx: &mut TestAppContext,
) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let mut first = page(group("old", Value::Null), vec![row(2, "old", 0)]);
    first.next_cursor = Some("second".into());
    let mut reloaded = page(group("new", Value::Null), vec![row(3, "new", 0)]);
    reloaded.summary.entries += 2;
    reloaded.next_cursor = Some("new-second".into());
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.evidence.seed_for_test(first);
        complete(
            board,
            Read::More("second".into()),
            Ok(ProjectEvidenceRead::StaleCursor),
            cx,
        );
        assert_eq!(board.evidence.pending.as_ref().unwrap().read, Read::First);
        hold_read(board, Read::First, cx);
    });
    assert_visible("project-evidence-group:old", view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-loading").is_none());
        let report = board.read(cx).evidence.report().unwrap();
        assert_eq!(report.summary.entries, 1);
        assert_eq!(report.next_cursor.as_deref(), Some("second"));
    });
    board.update(view, |board, cx| {
        board.finish_evidence(Err(subspace_api_client::Error::Network), cx);
    });
    assert_visible("project-evidence-group:old", view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-more").is_none());
        click_and_draw(window, "project-evidence-retry", cx);
        let pending = board.read(cx).evidence.pending.as_ref().unwrap();
        assert_eq!(pending.read, Read::First);
    });
    board.update(view, |board, cx| finish_pages(board, [reloaded], cx));
    assert_visible("project-evidence-group:new", view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-group:old").is_none());
        assert!(window.try_find("project-evidence-row:TST-2").is_none());
        let evidence = &board.read(cx).evidence;
        assert!(evidence.pending.is_none());
        let report = evidence.report().unwrap();
        assert_eq!(report.summary.entries, 3);
        assert_eq!(report.next_cursor.as_deref(), Some("new-second"));
    });
}

#[gpui_kit::test]
fn a_continuation_that_drops_a_group_keeps_the_visible_report_until_rebuilt(
    cx: &mut TestAppContext,
) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let mut first = page(group("old", Value::Null), vec![row(2, "old", 0)]);
    first.next_cursor = Some("second".into());
    let second = page(group("new", Value::Null), vec![row(3, "new", 0)]);
    assert!(first.valid_rows() && second.valid_rows());
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.evidence.seed_for_test(first);
        complete(
            board,
            Read::More("second".into()),
            Ok(ProjectEvidenceRead::Page(second.clone())),
            cx,
        );
        assert_eq!(board.evidence.pending.as_ref().unwrap().read, Read::First);
        hold_read(board, Read::First, cx);
    });
    assert_visible("project-evidence-row:TST-2", view);
    view.update(|window, cx| {
        let report = board.read(cx).evidence.report().unwrap();
        assert!(report.valid_rows());
        assert_eq!(report.next_cursor.as_deref(), Some("second"));
        assert!(window.try_find("project-evidence-row:TST-3").is_none());
    });
    board.update(view, |board, cx| finish_pages(board, [second], cx));
    assert_visible("project-evidence-row:TST-3", view);
    view.update(|window, cx| {
        assert!(board.read(cx).evidence.report().unwrap().valid_rows());
        assert!(window.try_find("project-evidence-row:TST-2").is_none());
    });
}

#[gpui_kit::test]
fn an_issue_crossing_the_cursor_renders_once_in_its_latest_group(cx: &mut TestAppContext) {
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let mut first = page(group("old", Value::Null), vec![row(2, "old", 0)]);
    first.next_cursor = Some("second".into());
    let second = page(group("new", Value::Null), vec![row(2, "new", 0)]);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.evidence.seed_for_test(first);
        complete(
            board,
            Read::More("second".into()),
            Ok(ProjectEvidenceRead::Page(second)),
            cx,
        );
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
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        complete(
            board,
            Read::Refresh(1),
            Err(subspace_api_client::Error::NotFound),
            cx,
        );
    });
    assert_visible("project-evidence-error", view);
    view.update(|window, cx| {
        assert!(board.read(cx).section == ProjectSection::Evidence);
        assert!(board.read(cx).evidence.visible());
        click_and_draw(window, "project-evidence-retry", cx);
        assert!(board.read(cx).evidence.pending.is_some());
    });
}
