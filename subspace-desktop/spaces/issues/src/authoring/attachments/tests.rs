use gpui_kit::TestAppContext;
use subspace_framework::dashboard::{
    Dashboard as _, chat_input::attachments::path_batch, composer::ComposerImagePaste,
};

use crate::tests::offline::{board_with_hub, offline, settle_board};

#[gpui_kit::test]
fn a_pending_composer_paste_is_ignored_while_the_issue_editor_is_open(cx: &mut TestAppContext) {
    let fixture = offline();
    let (board, cx) = board_with_hub(&fixture, cx);
    board.update(cx, |board, cx| board.open_detail("SUB-1".into(), cx));
    settle_board(&board, cx, |board| {
        board.authoring.root.is_some() && board.can_edit_issue()
    });
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("notes.txt");
    std::fs::write(&path, "Fixture notes").unwrap();
    let batch = path_batch([path]);
    let composer = cx.update(|window, cx| {
        let composer = board
            .read(cx)
            .authoring
            .root
            .as_ref()
            .unwrap()
            .entity
            .clone();
        board.update(cx, |board, cx| board.open_issue_editor(true, window, cx));
        assert_eq!(board.read(cx).modal(cx), None);
        board.update(cx, |board, cx| board.dismiss(window, cx));
        assert!(board.read(cx).full_editor_active());
        assert!(board.read(cx).palette_commands().is_empty());
        composer.update(cx, |_, cx| cx.emit(ComposerImagePaste(batch.clone())));
        composer
    });
    cx.run_until_parked();
    cx.update(|window, cx| {
        let issue = board.read(cx);
        assert!(
            issue
                .hub
                .as_ref()
                .unwrap()
                .comment_draft("1", None)
                .is_none()
        );
        board.update(cx, |board, cx| board.cancel_issue_editor(window, cx));
        composer.update(cx, |_, cx| cx.emit(ComposerImagePaste(batch)));
    });
    settle_board(&board, cx, |board| {
        board
            .hub
            .as_ref()
            .unwrap()
            .comment_draft("1", None)
            .is_some_and(|draft| draft.attachments().len() == 1)
    });
}
