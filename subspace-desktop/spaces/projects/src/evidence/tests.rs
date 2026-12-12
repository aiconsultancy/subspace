mod navigation;

use gpui_kit::{TestAppContext, VisualTestContext, point, px, test::TestWindowExt as _};
use serde_json::{Value, json};
use subspace_api_client::project_evidence::ProjectEvidence;
use subspace_framework::dashboard::{Dashboard, icon_button::IconButtonSize};

use super::{Availability, Filters, Read};
use crate::{
    Projects, Tab,
    view::tests::{Page, narrow, reachable, settle},
};

fn page(group: Value, rows: Vec<Value>) -> ProjectEvidence {
    serde_json::from_value(json!({
        "summary": {"issuesWithEvidence":rows.len(), "entries":rows.len(), "completedWithoutEvidence":3},
        "groups": [group], "items":rows, "nextCursor":null
    })).unwrap()
}

fn group(key: &str, bucket: Value) -> Value {
    let mut group = json!({"key":key, "tracker":null, "milestone":null, "issuesWithEvidence":1, "issuesTotal":4});
    if let Some(fields) = bucket.as_object() {
        group.as_object_mut().unwrap().extend(fields.clone());
    }
    group
}

fn row(number: usize, group: &str, screenshots: usize) -> Value {
    let id = format!("issue-{number}");
    let evidence = json!({
        "id":format!("entry-{number}"), "issueId":id, "title":"Playback completes without a dropped frame",
        "media":(0..screenshots).map(|image| json!({
            "id":format!("image-{number}-{image}"), "fileName":"Playback.png", "contentType":"image/png",
            "sizeBytes":512, "sha256":"fixture", "url":"https://example.com/fixture"
        })).collect::<Vec<_>>(),
        "createdBy":{"userId":"fixture-maker", "displayName":"Ione Venn", "isFormerMember":false,"kind":"human"},
        "source":"rest", "createdAt":"2026-11-28T12:00:00Z", "updatedAt":"2026-11-28T12:00:00Z",
        "version":1,"canEdit":false
    });
    json!({
        "id":id, "identifier":format!("TST-{number}"), "title":"Check playback and document the result",
        "type":"issue", "state":{"id":"done", "name":"Done","type":"completed"},
        "groupKey":group, "evidenceCount":1, "latestEvidenceAt":"2026-11-28T12:00:00Z",
        "evidence":[evidence]
    })
}

#[gpui_kit::test]
fn grouping_renders_the_directory_and_summary_counts(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let tracker = json!({"tracker":{"id":"tracker","identifier":"TST-1","title":"Playback"}});
    let milestone = json!({"milestone":{"id":"delivery","name":"First delivery"}});
    for (mode, key, bucket) in [
        ("tracker", "tracker", tracker),
        ("milestone", "delivery", milestone),
        ("none", "all", Value::Null),
        ("tracker", "none", Value::Null),
        ("milestone", "none", Value::Null),
    ] {
        board.update(view, |board, cx| {
            board.tab = Tab::Evidence;
            board.evidence.filters = Filters::parse(mode, "all").unwrap();
            board
                .evidence
                .seed_for_test(page(group(key, bucket), vec![row(2, key, 0)]));
            cx.notify();
        });
        settle(view);
        view.update(|window, cx| {
            assert!(
                window
                    .try_find(format!("project-evidence-group:{key}"))
                    .is_some()
            );
            assert!(window.try_find("project-evidence-issue:TST-2").is_some());
            assert!(window.try_find("inspector-fact:With evidence").is_some());
            assert!(window.try_find("inspector-fact:Items").is_some());
            assert!(window.try_find("inspector-fact:Done, none").is_some());
            assert!(
                board
                    .read(cx)
                    .status(cx)
                    .unwrap()
                    .ends_with("1 issue with evidence")
            );
        });
    }
}

#[gpui_kit::test]
fn the_page_shows_loading_error_and_empty_then_hides_when_unsupported(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.evidence.page = None;
        cx.notify();
    });
    assert_visible("project-evidence-loading", view);
    board.update(view, |board, cx| {
        board.finish_evidence(Err(subspace_api_client::Error::Network), cx)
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
        board.finish_evidence(Ok((Read::Refresh(1), None)), cx)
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

fn assert_visible(id: &'static str, view: &mut VisualTestContext) {
    settle(view);
    view.update(|window, _| assert!(window.try_find(id).is_some(), "{id}"));
}

#[gpui_kit::test]
fn a_refresh_keeps_the_rows_and_scroll_through_pending_equal_and_failed_replies(
    cx: &mut TestAppContext,
) {
    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    let report = page(
        group("all", Value::Null),
        (2..12).map(|number| row(number, "all", 0)).collect(),
    );
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board.evidence.seed_for_test(report.clone());
        cx.notify();
    });
    settle(view);
    board.update(view, |board, cx| {
        board
            .milestone_pages
            .evidence_scroll
            .set_offset(point(px(0.), px(-40.)));
        board.evidence.task = Some(cx.spawn(async |_, _| std::future::pending::<()>().await));
        cx.notify();
    });
    assert_rows_and_scroll(view, &board);
    board.update(view, |board, cx| {
        board.finish_evidence(Ok((Read::Refresh(1), Some(report.clone()))), cx)
    });
    assert_rows_and_scroll(view, &board);
    board.update(view, |board, cx| {
        board.finish_evidence(Err(subspace_api_client::Error::Network), cx)
    });
    assert_rows_and_scroll(view, &board);
    let mut updated = report;
    updated.summary.issues_with_evidence = 30;
    board.update(view, |board, cx| {
        board.finish_evidence(Ok((Read::Refresh(1), Some(updated))), cx)
    });
    assert_rows_and_scroll(view, &board);
    view.update(|_, cx| {
        assert!(
            board
                .read(cx)
                .status(cx)
                .unwrap()
                .ends_with("30 issues with evidence")
        )
    });
    board.update(view, |board, cx| {
        board.finish_evidence(Err(subspace_api_client::Error::Forbidden), cx)
    });
    view.update(|_, cx| assert!(board.read(cx).evidence.page.is_none()));
}

fn assert_rows_and_scroll(view: &mut VisualTestContext, board: &gpui_kit::Entity<Projects>) {
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-loading").is_none());
        assert!(window.try_find("project-evidence-row:TST-3").is_some());
        assert_eq!(
            board.read(cx).milestone_pages.evidence_scroll.offset().y,
            px(-40.)
        );
    });
}

#[gpui_kit::test]
fn narrow_evidence_keeps_filters_reachable_and_wraps_thumbnails(cx: &mut TestAppContext) {
    let (board, view) = narrow(IconButtonSize::ExtraLarge, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.tab = Tab::Evidence;
        board
            .evidence
            .seed_for_test(page(group("all", Value::Null), vec![row(2, "all", 5)]));
        cx.notify();
    });
    settle(view);
    reachable(
        "workspace-toolbar-trailing",
        &[
            ("project-evidence-group-by", "Tracker"),
            ("project-evidence-state", "All states"),
        ],
        view,
    );
    view.update(|window, _| {
        let row = window.find("project-evidence-row:TST-2").bounds();
        let first = window.find("project-evidence-image:image-2-0").bounds();
        let last = window.find("project-evidence-image:image-2-4").bounds();
        assert!(first.left() >= row.left() && last.right() <= row.right());
        assert!(last.top() > first.top());
    });
}

#[gpui_kit::test]
fn changing_project_or_access_retires_the_evidence_scope(cx: &mut TestAppContext) {
    use crate::requests::ProjectScope;

    let (board, view) = narrow(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        let first = ProjectScope::selected(board).unwrap();
        assert!(first.current(board));
        assert!(board.evidence.page.is_some());
        board.select("other-project", cx);
        assert!(board.evidence.page.is_none());
        assert!(!first.current(board));
        board
            .evidence
            .seed_for_test(page(group("all", Value::Null), Vec::new()));
        board.access_revision = board.access_revision.wrapping_add(1);
        assert!(!ProjectScope::selected(board).unwrap().current(board));
        board.follow_account(cx);
        assert!(board.evidence.page.is_none());
        assert!(board.selected.is_none());
    });
}
