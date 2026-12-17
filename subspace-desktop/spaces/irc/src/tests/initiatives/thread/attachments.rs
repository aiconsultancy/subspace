use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ExternalPaths, FileDropEvent, InputEvent as _, TestAppContext};
use subspace_client_irc::{Command, Event};

use super::{MESSAGE_TAGS, finished, front, inject, reply, settle};
use crate::tests::uploads::{
    connect,
    rehearse::{Rehearsed, rehearse},
    tray::server,
};

#[gpui_kit::test]
fn files_dropped_in_thread_stay_with_the_reply_and_send_with_its_tag(cx: &mut TestAppContext) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let conversation = front(&board, cx);
    let draft = conversation.read_with(cx, |view, _| view.reply_drafts.get("ask1").unwrap());
    let mock = server();
    connect(&conversation, &mock, cx);
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notes.txt");
    std::fs::write(&path, "Fixture notes").unwrap();

    drop_in_reply(path, cx);
    cx.update(|window, _| {
        assert_eq!(
            window
                .within("irc-thread-footer")
                .find("irc-retention")
                .label(),
            Some(crate::uploads::outgoing::VISIBILITY)
        );
    });
    assert!(conversation.read_with(cx, |view, _| view.tray.is_empty()));
    assert!(draft.read_with(cx, |draft, cx| draft.has_draft(cx)
        && draft.text(cx).is_empty()));

    cx.update(|window, cx| window.click("workspace-inspector-close", cx));
    settle(cx);
    cx.update(|window, cx| window.click("irc-drafts-nav", cx));
    settle(cx);
    cx.update(|window, cx| window.click(("menu-option", 0usize), cx));
    settle(cx);
    assert_eq!(draft.read_with(cx, |draft, _| draft.tray.items.len()), 1);
    cx.update(|window, cx| window.within("irc-reply-editor").click("message-send", cx));
    settle(cx);
    hub.read_with(cx, |hub, _| {
        assert!(matches!(hub.sent().last(), Some(Command::SendAllTogether {
            reply_to: Some(root), lines, ..
        }) if root == "ask1" && lines.iter().any(|line| line.contains("UPL-"))));
    });
    let wire = rehearse(&conversation, Rehearsed::Welcomed(MESSAGE_TAGS), cx);
    assert_eq!(wire.len(), 1);
    assert!(
        wire[0].starts_with("@+draft/reply=ask1 PRIVMSG "),
        "{wire:?}"
    );
    assert!(draft.read_with(cx, |draft, cx| draft.has_draft(cx)));
    let mut echo = reply("subspace", "attachment-echo", "ask1", 49);
    echo.text = wire[0].split_once(" :").unwrap().1.to_owned();
    inject(&hub, vec![Event::Line(echo)], cx);
    settle(cx);
    assert!(draft.read_with(cx, |draft, cx| !draft.has_draft(cx)));
}

fn drop_in_reply(path: std::path::PathBuf, cx: &mut gpui_kit::VisualTestContext) {
    let drop_at = cx.update(|window, cx| {
        let reply = window.within("irc-reply-editor");
        assert!(reply.find("irc-attach-file").visible());
        let position = reply.find("message-file-drop").bounds().center();
        window.dispatch_event(
            FileDropEvent::Entered {
                position,
                paths: ExternalPaths([path].into_iter().collect()),
            }
            .to_platform_input(),
            cx,
        );
        position
    });
    settle(cx);
    cx.update(|window, cx| {
        window.dispatch_event(
            FileDropEvent::Pending { position: drop_at }.to_platform_input(),
            cx,
        );
        window.render_frame(cx);
        let cues: Vec<_> = gpui_kit::base::test_support::texts(window)
            .into_iter()
            .filter(|text| text.visible() && text.text() == "Drop files to attach")
            .collect();
        assert_eq!(cues.len(), 1);
        let target = window
            .within("irc-reply-editor")
            .find("message-file-drop")
            .bounds();
        assert!(target.contains(&cues[0].bounds().center()));
        window.dispatch_event(
            FileDropEvent::Submit { position: drop_at }.to_platform_input(),
            cx,
        );
    });
    settle(cx);
}

#[gpui_kit::test]
fn the_thread_picker_and_markdown_draft_use_the_same_tray(cx: &mut TestAppContext) {
    let (board, _, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let conversation = front(&board, cx);
    let draft = conversation.read_with(cx, |view, _| view.reply_drafts.get("ask1").unwrap());
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("notes.txt");
    std::fs::write(&path, "Fixture notes").unwrap();

    cx.update(|window, cx| {
        window
            .within("irc-reply-editor")
            .click("irc-attach-file", cx)
    });
    assert!(cx.did_prompt_for_paths());
    cx.simulate_path_prompt_response(|_| Some(vec![path]));
    settle(cx);
    assert!(conversation.read_with(cx, |view, _| view.tray.is_empty()));
    assert_eq!(draft.read_with(cx, |draft, _| draft.tray.items.len()), 1);

    cx.update(|window, cx| {
        draft.update(cx, |draft, cx| draft.focus(window, cx));
    });
    cx.simulate_input("Fixture reply");
    settle(cx);
    cx.update(|window, cx| {
        window
            .within("irc-reply-editor")
            .click("irc-send-attachment", cx)
    });
    settle(cx);
    draft.read_with(cx, |draft, cx| {
        assert!(draft.text(cx).is_empty());
        assert_eq!(draft.tray.items.len(), 2);
    });

    cx.update(|window, cx| {
        window
            .within("irc-reply-editor")
            .click("irc-attachment-remove:1", cx);
    });
    settle(cx);
    assert_eq!(
        draft.read_with(cx, |draft, cx| draft.text(cx)),
        "Fixture reply"
    );
}
