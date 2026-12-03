//! A reply draft outlives the original message in the loaded transcript.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_client_irc::Event;
use subspace_framework::dashboard::{ChatInput, ChatInputEvent};

use super::super::{inject, remove::settle};
use super::thread::{finished, front, reply_input};
use crate::fixtures::{channel, message};
use crate::hub::Hub;
use crate::thread::MESSAGE_TAGS;

#[gpui_kit::test]
fn an_evicted_root_keeps_a_copyable_draft_and_refuses_send(cx: &mut TestAppContext) {
    let words = "Ready for review.";
    let (hub, input, cx) = open_reply(cx, words);
    evict_root(&hub, cx);
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    input.update(cx, |_, cx| cx.emit(ChatInputEvent::Submit(words.into())));
    settle(cx);
    assert_eq!(hub.read_with(cx, |hub, _| hub.sent().len()), before);
    input.read_with(cx, |input, cx| assert_eq!(input.text(cx), words));
    assert_can_copy(words, cx);
}

#[gpui_kit::test]
fn an_evicted_root_keeps_text_converted_to_an_attachment(cx: &mut TestAppContext) {
    let words = "**Ready for review.**";
    let (hub, input, cx) = open_reply(cx, words);
    cx.update(|window, cx| {
        window
            .within("irc-reply-editor")
            .click("irc-send-attachment", cx)
    });
    settle(cx);
    assert!(input.read_with(cx, |input, cx| input.text(cx).is_empty()));

    evict_root(&hub, cx);
    assert_can_copy(words, cx);
    let folder = tempfile::tempdir().unwrap();
    let path = folder.path().join("draft.md");
    cx.update(|window, cx| window.click("irc-save-reply:ask1:0", cx));
    assert!(cx.did_prompt_for_new_path());
    cx.simulate_new_path_selection(|_| Some(path.clone()));
    settle(cx);
    assert_eq!(std::fs::read_to_string(path).unwrap().trim_end(), words);
}

fn open_reply<'a>(
    cx: &'a mut TestAppContext,
    words: &str,
) -> (Entity<Hub>, Entity<ChatInput>, &'a mut VisualTestContext) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let conversation = front(&board, cx);
    let input = reply_input(&conversation, "ask1", cx);
    cx.update(|window, cx| input.update(cx, |input, cx| input.set_text(words, window, cx)));
    settle(cx);
    (hub, input, cx)
}

fn evict_root(hub: &Entity<Hub>, cx: &mut VisualTestContext) {
    let room = channel("#aurora-lyra");
    inject(
        hub,
        (0..crate::state::LINE_CAP)
            .map(|i| Event::Line(message(&room, "mira", "New history", i as i64 + 100)))
            .collect(),
        cx,
    );
}

fn assert_can_copy(words: &str, cx: &mut VisualTestContext) {
    cx.update(|window, cx| {
        assert!(window.find("irc-unavailable-replies").visible());
        window.click("irc-copy-reply:ask1", cx);
    });
    settle(cx);
    cx.update(|_, cx| {
        assert_eq!(
            cx.read_from_clipboard()
                .and_then(|item| item.text())
                .as_deref(),
            Some(words)
        )
    });
}
