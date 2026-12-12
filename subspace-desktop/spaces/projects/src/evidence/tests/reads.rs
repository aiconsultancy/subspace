use gpui_kit::{TestAppContext, test::TestWindowExt as _};
use serde_json::Value;
use subspace_framework::dashboard::icon_button::IconButtonSize;

use super::{Availability, Pages, Read, assert_visible, complete, group, page, row};
use crate::{
    Tab,
    view::tests::{Page, narrow, settle},
};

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
            board.finish_evidence(
                Ok(Some(Pages::first(page(
                    group("second", Value::Null),
                    vec![row(3, "second", 0)],
                )))),
                cx,
            );
        });
    });
    assert_visible("project-evidence-group:second", view);
    assert_visible("project-evidence-row:TST-2", view);
    assert_visible("project-evidence-row:TST-3", view);
    view.update(|window, _| assert!(window.try_find("project-evidence-retry").is_none()));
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
