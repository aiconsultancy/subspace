use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use std::path::PathBuf;
use subspace_framework::dashboard::{
    Dashboard as _, chat_input::attachments::path_batch, composer::ComposerImagePaste,
};

use crate::{
    Issues,
    editing::EditTarget,
    tests::{
        click_detail_control,
        offline::{Offline, board_with_hub, offline, offline_with, settle_board},
        press,
    },
};

#[gpui_kit::test]
fn a_pending_composer_paste_is_ingested_while_the_full_issue_editor_is_open(
    cx: &mut TestAppContext,
) {
    assert!(paste_with_issue_field_open(cx, EditTarget::Description));
}

#[gpui_kit::test]
fn a_composer_paste_is_ingested_while_the_inline_summary_editor_is_open(cx: &mut TestAppContext) {
    assert!(!paste_with_issue_field_open(cx, EditTarget::Summary));
}

#[gpui_kit::test]
fn a_pending_composer_paste_is_ignored_while_the_evidence_dialog_is_open(cx: &mut TestAppContext) {
    let fixture = offline_with(|request| {
        request
            .path
            .starts_with("/api/v1/issues/1/evidence")
            .then(|| (200, r#"{"items":[],"nextCursor":null}"#.into()))
    });
    let (board, cx) = open_with_composer(&fixture, cx);
    settle_board(&board, cx, |board| board.issue_evidence_count() == Some(0));
    click_detail_control(&board, cx, "issue-evidence-add");
    let dir = tempfile::tempdir().unwrap();
    let path = screenshot_path(&dir);
    emit_composer_paste(&board, cx, path.clone());
    cx.run_until_parked();
    assert!(cx.update(|_, cx| {
        let board = board.read(cx);
        board.issue_evidence_dialog_open()
            && board
                .hub
                .as_ref()
                .unwrap()
                .comment_draft("1", None)
                .is_none()
    }));
    press(cx, "escape");
    emit_composer_paste(&board, cx, path);
    settle_board(&board, cx, has_comment_attachment);
}

fn paste_with_issue_field_open(cx: &mut TestAppContext, target: EditTarget) -> bool {
    let fixture = offline();
    let (board, cx) = open_with_composer(&fixture, cx);
    cx.update(|window, cx| {
        board.update(cx, |board, cx| board.edit_issue_field(target, window, cx));
        assert_eq!(board.read(cx).modal(cx), None);
        board.update(cx, |board, cx| board.dismiss(window, cx));
        assert!(board.read(cx).editor.is_some());
        assert!(board.read(cx).palette_commands().is_empty());
    });
    let dir = tempfile::tempdir().unwrap();
    emit_composer_paste(&board, cx, screenshot_path(&dir));
    settle_board(&board, cx, has_comment_attachment);
    cx.update(|_, cx| board.read(cx).full_editor_active())
}

fn open_with_composer<'a>(
    fixture: &Offline,
    cx: &'a mut TestAppContext,
) -> (Entity<Issues>, &'a mut VisualTestContext) {
    let (board, cx) = board_with_hub(fixture, cx);
    board.update(cx, |board, cx| board.open_detail("SUB-1".into(), cx));
    settle_board(&board, cx, |board| {
        board.authoring.root.is_some() && board.can_edit_issue()
    });
    (board, cx)
}

fn screenshot_path(dir: &tempfile::TempDir) -> PathBuf {
    let path = dir.path().join("screenshot.png");
    image::DynamicImage::new_rgb8(1, 1).save(&path).unwrap();
    path
}

fn emit_composer_paste(board: &Entity<Issues>, cx: &mut VisualTestContext, path: PathBuf) {
    let batch = path_batch([path]);
    cx.update(|_, cx| {
        let composer = board
            .read(cx)
            .authoring
            .root
            .as_ref()
            .unwrap()
            .entity
            .clone();
        composer.update(cx, |_, cx| cx.emit(ComposerImagePaste(batch)));
    });
}

fn has_comment_attachment(board: &Issues) -> bool {
    board
        .hub
        .as_ref()
        .unwrap()
        .comment_draft("1", None)
        .is_some_and(|draft| draft.attachments().len() == 1)
}
