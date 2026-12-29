mod milestone;
mod navigation;
mod reads;
mod refresh;

use std::{
    future::ready,
    pin::pin,
    task::{Context, Poll, Waker},
};

use gpui_kit::{TestAppContext, VisualTestContext, point, px, test::TestWindowExt as _};
use serde_json::{Value, json};
use subspace_api_client::{
    Error,
    project_evidence::{ProjectEvidence, ProjectEvidenceRead::Page as EvidencePage},
};
use subspace_framework::dashboard::{Dashboard, icon_button::IconButtonSize};

use super::{Availability, Filters, PageResponse, Pending, Read, ReadResult};
use crate::view::tests::narrow_no_frame;
use crate::view::tests::wide_no_frame;
use crate::{
    ProjectSection, Projects,
    view::tests::{Page, reachable, settle},
};

pub(super) fn page(group: Value, rows: Vec<Value>) -> ProjectEvidence {
    serde_json::from_value(json!({
        "summary": {"issuesWithEvidence":rows.len(), "entries":rows.len(), "completedWithoutEvidence":3},
        "groups": [group], "items":rows, "nextCursor":null
    })).unwrap()
}

pub(super) fn group(key: &str, bucket: Value) -> Value {
    let mut group = json!({"key":key, "tracker":null, "milestone":null, "issuesWithEvidence":1, "issuesTotal":4});
    if let Some(fields) = bucket.as_object() {
        group.as_object_mut().unwrap().extend(fields.clone());
    }
    group
}

pub(super) fn row(number: usize, group: &str, screenshots: usize) -> Value {
    let id = format!("issue-{number}");
    let evidence = json!({
        "id":format!("entry-{number}"), "issueId":id, "title":"Playback completes without a dropped frame",
        "media":(0..screenshots).map(|image| json!({
            "id":format!("image-{number}-{image}"), "fileName":"Playback.png", "contentType":"image/png",
            "sizeBytes":512, "sha256":"fixture", "url":"https://example.com/fixture"
        })).collect::<Vec<_>>(),
        "createdBy":{"userId":"fixture-maker", "displayName":"Ione Venn", "isFormerMember":false,"kind":"human"},
        "source":"rest", "createdAt":"2026-11-28T12:00:00Z", "updatedAt":"2026-11-28T12:00:00Z",
        "version":1,"mediaRevision":screenshots,"canEdit":false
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
    let (board, view) = wide_no_frame(IconButtonSize::Small, Page::Overview, cx);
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
            board.section = ProjectSection::Evidence;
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

fn assert_visible(id: &'static str, view: &mut VisualTestContext) {
    settle(view);
    view.update(|window, _| assert!(window.try_find(id).is_some(), "{id}"));
}

#[gpui_kit::test]
fn a_refresh_keeps_the_rows_and_scroll_through_pending_equal_and_failed_replies(
    cx: &mut TestAppContext,
) {
    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    let report = page(
        group("all", Value::Null),
        (2..12).map(|number| row(number, "all", 0)).collect(),
    );
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board.evidence.seed_for_test(report.clone());
        cx.notify();
    });
    settle(view);
    board.update(view, |board, cx| {
        board.evidence.scroll.set_offset(point(px(0.), px(-40.)));
        hold_read(board, Read::Refresh(1), cx);
        cx.notify();
    });
    assert_rows_and_scroll(view, &board);
    board.update(view, |board, cx| {
        complete(
            board,
            Read::Refresh(1),
            Ok(EvidencePage(report.clone())),
            cx,
        )
    });
    assert_rows_and_scroll(view, &board);
    board.update(view, |board, cx| {
        complete(board, Read::Refresh(1), Err(Error::Network), cx)
    });
    assert_rows_and_scroll(view, &board);
    let mut updated = report;
    updated.summary.issues_with_evidence = 30;
    board.update(view, |board, cx| {
        complete(board, Read::Refresh(1), Ok(EvidencePage(updated)), cx);
    });
    assert_rows_and_scroll(view, &board);
    view.update(|_, cx| {
        let summary = board.read(cx).evidence_summary().unwrap();
        assert_eq!(summary.issues_with_evidence, 30);
    });
    board.update(view, |board, cx| {
        complete(board, Read::Refresh(1), Err(Error::Forbidden), cx)
    });
    view.update(|_, cx| assert!(board.read(cx).evidence.pages.is_none()));
}

fn assert_rows_and_scroll(view: &mut VisualTestContext, board: &gpui_kit::Entity<Projects>) {
    settle(view);
    view.update(|window, cx| {
        assert!(window.try_find("project-evidence-loading").is_none());
        assert!(window.try_find("project-evidence-row:TST-3").is_some());
        assert_eq!(board.read(cx).evidence.scroll.offset().y, px(-40.));
    });
}

#[gpui_kit::test]
fn narrow_evidence_keeps_filters_reachable_and_wraps_thumbnails(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::ExtraLarge, Page::Overview, cx);
    board.update(view, |board, cx| {
        board.section = ProjectSection::Evidence;
        board
            .evidence
            .seed_for_test(page(group("all", Value::Null), vec![row(2, "all", 5)]));
        cx.notify();
    });
    settle(view);
    reachable(
        "workspace-toolbar-leading",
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

    let (board, view) = narrow_no_frame(IconButtonSize::Small, Page::Overview, cx);
    board.update(view, |board, cx| {
        let first = ProjectScope::selected(board).unwrap();
        assert!(first.current(board));
        assert!(board.evidence.pages.is_some());
        board.select("other-project", cx);
        assert!(board.evidence.pages.is_none());
        assert!(!first.current(board));
        board
            .evidence
            .seed_for_test(page(group("all", Value::Null), Vec::new()));
        board.access_revision = board.access_revision.wrapping_add(1);
        assert!(!ProjectScope::selected(board).unwrap().current(board));
        board.follow_account(cx);
        assert!(board.evidence.pages.is_none());
        assert!(board.selected.is_none());
    });
}

fn hold_read(board: &mut Projects, read: Read, cx: &gpui_kit::Context<Projects>) {
    board.evidence.pending = Some(Pending {
        read,
        _task: cx.spawn(async |_, _| std::future::pending::<()>().await),
    });
}

fn complete(
    board: &mut Projects,
    read: Read,
    result: PageResponse,
    cx: &mut gpui_kit::Context<Projects>,
) {
    hold_read(board, read, cx);
    let mut result = Some(result);
    finish_read(board, |_| result.take().expect("expected one response"), cx);
}

fn finish_pages(
    board: &mut Projects,
    pages: impl IntoIterator<Item = ProjectEvidence>,
    cx: &mut gpui_kit::Context<Projects>,
) {
    let mut pages = pages.into_iter();
    finish_read(
        board,
        |_| Ok(EvidencePage(pages.next().expect("expected a page"))),
        cx,
    );
}

fn finish_read(
    board: &mut Projects,
    fetch: impl FnMut(Option<String>) -> PageResponse,
    cx: &mut gpui_kit::Context<Projects>,
) {
    let read = board.evidence.pending.as_ref().unwrap().read.clone();
    let result = read_ready(read, board.evidence.restoring_row(), fetch);
    board.finish_evidence(result, cx);
}

pub(super) fn read_ready(
    read: Read,
    restoring_row: bool,
    mut fetch: impl FnMut(Option<String>) -> PageResponse,
) -> Result<ReadResult, subspace_api_client::Error> {
    let mut read = pin!(read.read_with(restoring_row, |cursor| ready(fetch(cursor))));
    match read.as_mut().poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(result) => result,
        Poll::Pending => panic!("the fixture pages are ready"),
    }
}
