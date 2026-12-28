use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use gpui_kit::{Role, TestAppContext, VisualTestContext, test::TestWindowExt as _};

use crate::tests::{has, label, offline::settle_board, press, render};

use super::super::{PATH, change_scope, open, reload, wait_for_evidence};
use super::{media_fixture, media_fixture_with_screenshot};

const ORDINARY: &str = "image-panel-open:issue-image";
const OPEN: &str = "issue-evidence-image-open:screenshot-a";
const VIEWER_COUNT: &str = "image-viewer-count";

#[gpui_kit::test]
fn evidence_viewer_pages_within_the_entry_and_returns_focus(cx: &mut TestAppContext) {
    let fixture = media_fixture();
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    cx.update(|window, cx| crate::tests::click_id(window, OPEN, cx));
    render(cx);
    for action in [
        "issue-evidence-add",
        "issue-evidence-edit:entry-a",
        "issue-evidence-remove:entry-a",
        "issue-evidence-remove-image:screenshot-a",
    ] {
        assert!(!has(cx, action), "{action}");
    }
    cx.update(|_, cx| {
        let board = board.read(cx);
        assert!(!board.palette_commands().is_empty());
        assert!(board.issue_evidence_commands().is_empty());
    });
    cx.update(|window, _| {
        let dialog = window.find("image-viewer");
        assert_eq!(dialog.role(), Some(Role::Dialog));
        assert_eq!(dialog.label(), Some("screenshot-a.png"));
        assert_eq!(window.find("issue-page").role(), Some(Role::Group));
    });
    assert_eq!(
        label(cx, VIEWER_COUNT).as_deref(),
        Some("1 of 2 in this entry")
    );
    press(cx, "right");
    press(cx, "right");
    assert_eq!(
        label(cx, VIEWER_COUNT).as_deref(),
        Some("2 of 2 in this entry")
    );
    settle_board(&board, cx, |_| {
        fixture
            .mock
            .requests()
            .iter()
            .any(|r| r.path == format!("{PATH}/entry-a/images/screenshot-b"))
    });
    assert!(!fixture.mock.requests().iter().any(|r| {
        (r.path.starts_with("/api/v1/issues/media/")
            || r.path.starts_with("/api/v1/issues/attachments/"))
            && r.path.contains("screenshot-")
    }));
    press(cx, "left");
    assert_eq!(
        label(cx, VIEWER_COUNT).as_deref(),
        Some("1 of 2 in this entry")
    );
    press(cx, "escape");
    cx.update(|window, _| {
        assert_eq!(window.find(OPEN).focused(), Some(true));
        assert_ne!(window.find("issue-page").role(), Some(Role::Group));
    });
}

#[gpui_kit::test]
fn a_scope_epoch_change_clears_only_evidence_previews_and_viewer(cx: &mut TestAppContext) {
    let fixture = media_fixture();
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    settle_board(&board, cx, |board| {
        board
            .issue_view
            .snapshot
            .as_ref()
            .is_some_and(|issue| !issue.images().items().is_empty())
    });
    wait_for_previews(cx);

    let evidence_fetches = || {
        fixture
            .mock
            .requests()
            .iter()
            .filter(|request| request.path == format!("{PATH}/entry-a/images/screenshot-a"))
            .count()
    };
    let before = evidence_fetches();
    cx.update(|window, cx| {
        board.update(cx, |board, cx| {
            let media = crate::media::view::descriptor(board, "issue-image").unwrap();
            board.open_image(media, "Chart".into(), window, cx);
        });
    });
    assert!(cx.update(|_, cx| board.read(cx).media.is_open()));
    change_scope(&board, cx);
    render(cx);
    assert!(has(cx, "image-viewer"));
    assert_eq!(
        label(cx, VIEWER_COUNT).as_deref(),
        Some("1 of 1 on this issue")
    );
    press(cx, "escape");
    assert_eq!(label(cx, ORDINARY).as_deref(), Some("Open Chart.png"));

    wait_for_evidence(&board, cx);
    cx.update(|window, cx| crate::tests::click_id(window, OPEN, cx));
    assert!(cx.update(|_, cx| board.read(cx).media.is_open()));
    settle_board(&board, cx, |_| evidence_fetches() > before);
    change_scope(&board, cx);
    render(cx);
    assert!(!has(cx, "image-viewer"));
    cx.update(|window, cx| assert_eq!(window.focused(cx), Some(board.read(cx).focus.clone())));
}

#[gpui_kit::test]
fn removing_the_open_screenshot_returns_focus_to_the_evidence_section(cx: &mut TestAppContext) {
    let screenshot = Arc::new(AtomicBool::new(true));
    let fixture = media_fixture_with_screenshot(screenshot.clone());
    let (board, cx) = open(&fixture, cx);
    wait_for_evidence(&board, cx);
    cx.update(|window, cx| crate::tests::click_id(window, OPEN, cx));
    render(cx);
    assert!(has(cx, "image-viewer"));
    screenshot.store(false, Ordering::Release);
    reload(&board, cx);
    assert!(!has(cx, "image-viewer"));
    assert!(!has(cx, OPEN));
    cx.update(|window, _| assert_eq!(window.find("issue-evidence").focused(), Some(true)));
}

pub(super) fn wait_for_previews(cx: &mut VisualTestContext) {
    render(cx);
    let ready = Instant::now() + Duration::from_secs(10);
    while label(cx, ORDINARY).as_deref() != Some("Open Chart.png")
        || label(cx, OPEN).as_deref() != Some("Open screenshot-a.png")
    {
        assert!(Instant::now() < ready, "image previews did not load");
        std::thread::sleep(Duration::from_millis(10));
        render(cx);
    }
}
