use std::time::Duration;

use gpui_kit::{Bounds, Pixels, TestAppContext, VisualTestContext, test::TestWindowExt as _};
use serde_json::json;
use subspace_framework::dashboard::{
    animated_collapsible::{DISCLOSURE_DURATION, Disclosure},
    icon_button::IconButtonSize,
};

use super::{Page, writable_record};
use crate::milestone_page::{HoverPreview, IssuePreview};
use crate::view::tests::narrow_no_frame;

#[gpui_kit::test]
fn a_loaded_milestone_preview_grows_from_its_loading_height(cx: &mut TestAppContext) {
    let (board, view) = narrow_no_frame(IconButtonSize::default(), Page::Overview, cx);
    board.update(view, |board, cx| {
        let mut record = writable_record();
        record.milestones = Ok(vec![
            serde_json::from_value(json!({
                "id": "delivery", "name": "First delivery", "targetDate": "2026-12-14",
                "status": "next", "version": 1
            }))
            .unwrap(),
        ]);
        board.record = Some(Ok(record));
        let mut disclosure = Disclosure::default();
        disclosure.set_open(true, cx);
        board.milestone_pages.preview = Some(HoverPreview {
            milestone: "delivery".into(),
            disclosure,
        });
        cx.notify();
    });
    preview(view, Duration::ZERO);
    let loading = preview(view, DISCLOSURE_DURATION);
    board.update(view, |board, cx| {
        board
            .milestone_pages
            .apply_issue_preview("delivery".into(), Ok(fixture_issues()), cx);
        cx.notify();
    });
    let first = preview(view, Duration::ZERO);
    let halfway = preview(view, DISCLOSURE_DURATION / 2);
    let loaded = preview(view, DISCLOSURE_DURATION);
    assert_eq!(loading.origin, loaded.origin);
    assert_eq!(first.size.height, loading.size.height);
    assert!(first.size.height < halfway.size.height);
    assert!(halfway.size.height < loaded.size.height);
}

fn preview(view: &mut VisualTestContext, elapsed: Duration) -> Bounds<Pixels> {
    view.executor().advance_clock(elapsed);
    view.update(|window, cx| {
        window.render_frame(cx);
        window.find("timeline-milestone-preview").bounds()
    })
}

fn fixture_issues() -> IssuePreview {
    IssuePreview {
        items: (1..=3)
            .map(|n| {
                serde_json::from_value(json!({
                    "id": n.to_string(), "identifier": format!("TST-{n}"),
                    "projectId": "project-sub", "projectKey": "TST", "type": "issue",
                    "title": "Delivery check", "state": {
                        "id": "started", "type": "started", "name": "In progress"
                    }, "priority": 2, "labels": [], "blocked": false,
                    "createdAt": "2026-11-01T00:00:00Z", "updatedAt": "2026-11-01T00:00:00Z",
                    "lastActivityAt": "2026-11-01T00:00:00Z",
                    "version": 1, "commentCount": 0, "todoCounts": { "total": 0, "done": 0 }
                }))
                .unwrap()
            })
            .collect(),
        more: false,
    }
}
