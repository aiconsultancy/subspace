//! The inspector and channel editors, with independent draft and send paths.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, TestAppContext, VisualTestContext};
use subspace_client_irc::{Command, Event};

use super::{MESSAGE_TAGS, SHIP, channel, finished, front, inject, network_id, settle};
use crate::conversation::Conversation;

pub(crate) fn reply_input(
    conversation: &Entity<Conversation>,
    root: &str,
    cx: &mut VisualTestContext,
) -> Entity<subspace_framework::dashboard::ChatInput> {
    conversation.read_with(cx, |view, cx| {
        view.reply_drafts
            .get(root)
            .unwrap()
            .read(cx)
            .input()
            .clone()
    })
}

#[gpui_kit::test]
fn reply_in_thread_sends_to_the_channel_with_the_reply_tag(cx: &mut TestAppContext) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let conversation = front(&board, cx);
    let channel_input = conversation.read_with(cx, |view, _| view.composer().clone());
    let input = reply_input(&conversation, "ask1", cx);
    cx.update(|window, cx| {
        assert!(
            window
                .within("workspace-inspector-footer")
                .find("irc-reply-editor")
                .visible()
        );
        channel_input.update(cx, |input, cx| input.set_text("Channel draft", window, cx));
        input.update(cx, |input, cx| input.set_text("Thanks, Lark.", window, cx));
    });
    settle(cx);
    cx.update(|window, cx| window.within("irc-reply-editor").click("message-send", cx));
    settle(cx);
    hub.read_with(cx, |hub, _| {
        assert_eq!(
            hub.sent().last(),
            Some(&Command::Reply {
                buffer: channel(SHIP),
                msgid: "ask1".into(),
                text: "Thanks, Lark.".into(),
            })
        );
    });
    input.read_with(cx, |input, cx| assert!(input.text(cx).is_empty()));
    channel_input.read_with(cx, |input, cx| assert_eq!(input.text(cx), "Channel draft"));
}

#[gpui_kit::test]
fn changing_threads_and_reopening_the_inspector_keep_independent_drafts(cx: &mut TestAppContext) {
    let (board, _, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let conversation = front(&board, cx);
    let input = reply_input(&conversation, "ask1", cx);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_text("Draft for first", window, cx)
        })
    });
    settle(cx);
    cx.update(|window, cx| window.click("workspace-inspector-close", cx));
    settle(cx);
    cx.update(|window, cx| window.click("irc-resume-reply", cx));
    settle(cx);
    assert_eq!(reply_input(&conversation, "ask1", cx), input);
    board.update_in(cx, |board, window, cx| {
        crate::thread::open(board, &channel(SHIP), "r1".into(), window, cx)
    });
    settle(cx);
    let other = reply_input(&conversation, "r1", cx);
    other.read_with(cx, |input, cx| assert!(input.text(cx).is_empty()));
    cx.update(|window, cx| window.click("workspace-inspector-close", cx));
    settle(cx);
    cx.update(|window, cx| window.click("irc-resume-reply", cx));
    settle(cx);
    assert_eq!(reply_input(&conversation, "ask1", cx), input);
    board.read_with(cx, |view, _| {
        assert_eq!(view.threads.chosen(&channel(SHIP)), Some("ask1"));
    });
    input.read_with(cx, |input, cx| {
        assert_eq!(input.text(cx), "Draft for first")
    });
}

#[gpui_kit::test]
fn replying_from_the_transcript_focuses_the_inspector_and_keeps_the_draft_through_cap_changes(
    cx: &mut TestAppContext,
) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    let conversation = front(&board, cx);
    let room = channel(SHIP);
    let original = hub.read_with(cx, |hub, _| {
        hub.state
            .buffer(&room)
            .unwrap()
            .entries
            .iter()
            .find(|entry| entry.line.id.as_deref() == Some("ask1"))
            .unwrap()
            .seq
    });
    conversation.update_in(cx, |view, window, cx| {
        crate::conversation::reply_in_thread(view, original, window, cx);
    });
    settle(cx);
    cx.simulate_input("Ready for review.");
    settle(cx);
    let input = reply_input(&conversation, "ask1", cx);
    input.read_with(cx, |input, cx| {
        assert_eq!(input.text(cx), "Ready for review.")
    });
    conversation.read_with(cx, |view, cx| {
        assert!(view.composer().read(cx).text(cx).is_empty())
    });

    inject(&hub, vec![capabilities(vec![])], cx);
    cx.update(|window, _| assert!(window.find("irc-thread-reply-refused").visible()));
    input.read_with(cx, |input, cx| {
        assert_eq!(input.text(cx), "Ready for review.")
    });
    inject(&hub, vec![capabilities(vec![MESSAGE_TAGS.into()])], cx);
    cx.update(|window, cx| window.within("irc-reply-editor").click("message-send", cx));
    settle(cx);
    hub.read_with(cx, |hub, _| {
        assert_eq!(
            hub.sent().last(),
            Some(&Command::Reply {
                buffer: room,
                msgid: "ask1".into(),
                text: "Ready for review.".into(),
            })
        );
    });
}

fn capabilities(enabled: Vec<String>) -> Event {
    Event::Capabilities {
        network: network_id(),
        enabled,
    }
}

#[gpui_kit::test]
fn drafts_reopen_the_exact_reply_and_preserve_both_cursors(cx: &mut TestAppContext) {
    let (board, _, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|_, cx| subspace_framework::dashboard::bind_keys(cx));
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let conversation = front(&board, cx);
    let reply = reply_input(&conversation, "ask1", cx);
    let message = conversation.read_with(cx, |view, _| view.composer().clone());
    cx.update(|window, cx| {
        message.update(cx, |input, cx| {
            input.set_text("Channel draft", window, cx);
            input.set_selection(7..7, cx);
        });
        reply.update(cx, |input, cx| {
            input.set_text("First reply", window, cx);
            input.set_selection(5..5, cx);
        });
    });
    settle(cx);
    board.update_in(cx, |board, window, cx| {
        crate::thread::open(board, &channel(SHIP), "r1".into(), window, cx)
    });
    settle(cx);
    let other = reply_input(&conversation, "r1", cx);
    other.update_in(cx, |input, window, cx| {
        input.set_text("Second reply", window, cx)
    });
    settle(cx);
    cx.update(|window, cx| window.click("workspace-inspector-close", cx));
    settle(cx);
    cx.update(|window, cx| {
        assert_eq!(window.find("irc-drafts-nav").label(), Some("Drafts · 3"));
        window.click("irc-drafts-nav", cx);
    });
    settle(cx);
    cx.simulate_input("First");
    settle(cx);
    cx.simulate_keystrokes("enter");
    settle(cx);
    assert_eq!(reply_input(&conversation, "ask1", cx), reply);
    board.read_with(cx, |board, _| {
        assert_eq!(board.threads.chosen(&channel(SHIP)), Some("ask1"));
        assert!(board.threads.is_pinned(&channel(SHIP)));
    });
    cx.simulate_input(" edited");
    reply.read_with(cx, |input, cx| {
        assert_eq!(input.text(cx), "First edited reply")
    });
    other.read_with(cx, |input, cx| assert_eq!(input.text(cx), "Second reply"));
    cx.update(|window, cx| window.click("irc-drafts-nav", cx));
    settle(cx);
    cx.simulate_keystrokes("enter");
    settle(cx);
    cx.simulate_input(" edited");
    message.read_with(cx, |input, cx| {
        assert_eq!(input.text(cx), "Channel edited draft")
    });
}

#[gpui_kit::test]
fn drafts_switch_conversations_and_drop_cleared_messages(cx: &mut TestAppContext) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    let conversation = front(&board, cx);
    let input = conversation.read_with(cx, |view, _| view.composer().clone());
    input.update_in(cx, |input, window, cx| {
        input.set_text("Ship draft", window, cx)
    });
    let starbase = channel("#aurora-starbase");
    inject(
        &hub,
        vec![Event::Joined {
            buffer: starbase.clone(),
        }],
        cx,
    );
    board.update(cx, |board, cx| crate::view::reveal(board, &starbase, cx));
    settle(cx);
    cx.update(|window, cx| window.click("irc-drafts-nav", cx));
    settle(cx);
    cx.update(|window, cx| window.click(("menu-option", 0usize), cx));
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.dock.focused, Some(channel(SHIP)))
    });
    input.update_in(cx, |input, window, cx| input.clear(window, cx));
    settle(cx);
    cx.update(|window, _| assert_eq!(window.find("irc-drafts-nav").label(), Some("Drafts")));
}
