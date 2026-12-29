use super::{has, opened, press, render, settle_board};
use crate::media::{Preview, key, view::descriptor};
use gpui_kit::{Entity, TestAppContext, VisualTestContext, point, px, test::TestWindowExt as _};

#[gpui_kit::test]
fn raster_attachments_preview_once_and_can_be_removed_and_restored(cx: &mut TestAppContext) {
    let (fixture, board, cx) = opened(cx);
    render(cx);
    assert!(has(cx, "attachment-open-image:a"));
    assert!(!has(cx, "image-panel-open:a"));
    let preview = "attachment-open-image:raster";
    click_attachment(&board, cx, preview);
    assert!(has(cx, "image-viewer"));
    settle_board(&board, cx, |board| {
        descriptor(board, "raster").is_some_and(|media| {
            matches!(board.media.cache.get(&key(&media)), Some(Preview::Ready(_)))
        })
    });
    assert!(
        fixture
            .mock
            .requests()
            .iter()
            .any(|r| r.path == "/api/v1/issues/attachments/raster")
    );
    press(cx, "escape");
    click_attachment(&board, cx, "attachment-remove:raster");
    settle_board(&board, cx, |board| {
        board.issue_view.snapshot.as_ref().is_some_and(|issue| {
            issue.files().recovery.undo() == Some("raster") && issue.files().items().len() == 1
        })
    });
    render(cx);
    assert!(!has(cx, preview));
    assert!(has(cx, "attachment-undo"));
    click_attachment(&board, cx, "removed-attachments-toggle");
    click_attachment(&board, cx, "attachment-restore:raster");
    settle_board(&board, cx, |board| {
        board.issue_view.snapshot.as_ref().is_some_and(|issue| {
            issue.files().items().len() == 2 && issue.files().recovery.items().is_empty()
        })
    });
    render(cx);
    assert!(has(cx, preview));
    assert!(!has(cx, "attachment-undo"));
}

fn click_attachment(board: &Entity<crate::Issues>, cx: &mut VisualTestContext, id: &'static str) {
    cx.update(|window, cx| {
        let scroll = &board.read(cx).issue_view.scroll;
        let y =
            scroll.offset().y + scroll.bounds().center().y - window.find(id).bounds().center().y;
        scroll.set_offset(point(px(0.), y.clamp(-scroll.max_offset().y, px(0.))));
    });
    render(cx);
    cx.update(|window, cx| crate::tests::click_id_current(window, id, cx));
    render(cx);
}
