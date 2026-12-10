//! Reactions on the Thread tab as it is built: a reaction row under a
//! request leaves its linked status line and that line's status element
//! as they were, the tab shows the root's and the replies' pills
//! read-only, and reacting keeps the inspector draft separate.

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Entity, Role, SharedString, TestAppContext, VisualTestContext};
use subspace_client_irc::{Command, Event, ReactionError, Update};

use super::super::{inject, remove::settle};
use super::fleet::ship;
use super::thread::{asked, finished, front, progress, reply, reply_input, seq};
use crate::fixtures::{at, channel, network_id};
use crate::hub::Hub;
use crate::thread::MESSAGE_TAGS;

const SHIP: &str = "#aurora-lark";

fn reaction(msgid: &str, value: &str, nick: &str) -> Update {
    let mut reaction =
        subspace_client_irc::test_support::reaction(channel(SHIP), msgid, value, nick);
    reaction.time = at(50);
    Update::Reaction(reaction)
}

fn receive(hub: &Entity<Hub>, updates: Vec<Update>, cx: &mut VisualTestContext) {
    hub.update(cx, |hub, cx| crate::hub::receive(hub, updates, at(51), cx));
    settle(cx);
    cx.update(|window, cx| window.render_frame(cx));
}

/// The ship's thread with reaction support and a reaction on the request
/// and on each reply.
fn reacted(cx: &mut TestAppContext) -> (Entity<crate::Irc>, Entity<Hub>, &mut VisualTestContext) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    receive(
        &hub,
        vec![
            Update::ReactionSupport {
                network: network_id(),
                supported: true,
            },
            reaction("ask1", "👍", "mira"),
            reaction("r1", "👀", "mira"),
            reaction("r2", "🎉", "aurora-lark"),
        ],
        cx,
    );
    (board, hub, cx)
}

#[gpui_kit::test]
fn a_reaction_row_leaves_the_linked_status_line_and_its_status_element(cx: &mut TestAppContext) {
    let (_board, hub, cx) = reacted(cx);
    let ask1 = seq(&hub, "ask1", cx);
    cx.update(|window, _| {
        assert!(
            window
                .try_find(SharedString::from(format!("irc-line:{ask1}:reaction:0")))
                .is_some(),
            "the request's pill shows"
        );
        assert_eq!(window.find("irc-status:ask1").role(), Some(Role::Button));
        assert_eq!(
            window.find("irc-status:ask1:live").role(),
            Some(Role::Status),
            "the status element stays beside the linked line"
        );
    });
}

#[gpui_kit::test]
fn the_thread_tab_keeps_the_root_pill_read_only_and_replies_interactive(cx: &mut TestAppContext) {
    let (_board, hub, cx) = reacted(cx);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let (ask1, r1, r2) = (
        seq(&hub, "ask1", cx),
        seq(&hub, "r1", cx),
        seq(&hub, "r2", cx),
    );
    cx.update(|window, cx| window.render_frame(cx));
    cx.update(|window, _| {
        let root = window.find(format!("irc-thread-line:{ask1}:reaction:0:pill"));
        assert_ne!(
            root.role(),
            Some(Role::Button),
            "the channel also shows this pill"
        );
        for at in [r1, r2] {
            let pill = window.find(format!("irc-line:{at}:reaction:0"));
            assert_eq!(
                pill.role(),
                Some(Role::Button),
                "reply reactions stay interactive"
            );
        }
    });
    let sent = hub.read_with(cx, |hub, _| hub.sent().len());
    cx.update(|window, cx| {
        window.click(
            SharedString::from(format!("irc-thread-line:{ask1}:reaction:0:pill")),
            cx,
        )
    });
    settle(cx);
    assert_eq!(
        hub.read_with(cx, |hub, _| hub.sent().len()),
        sent,
        "selecting a pill in the tab sends nothing"
    );
}

#[gpui_kit::test]
fn reacting_keeps_the_independent_reply_draft(cx: &mut TestAppContext) {
    let (board, hub, cx) = reacted(cx);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let input = reply_input(&front(&board, cx), "ask1", cx);
    cx.update(|window, cx| {
        input.update(cx, |input, cx| {
            input.set_text("Ready for review.", window, cx)
        })
    });
    settle(cx);
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    let r1 = seq(&hub, "r1", cx);
    cx.update(|window, cx| {
        window.click(SharedString::from(format!("irc-line:{r1}:reaction:0")), cx)
    });
    settle(cx);
    let sent = hub.read_with(cx, |hub, _| hub.sent()[before..].to_vec());
    assert!(matches!(sent.as_slice(), [Command::React { msgid, .. }] if msgid == "r1"));
    input.read_with(cx, |input, cx| {
        assert_eq!(input.text(cx), "Ready for review.")
    });
}

#[gpui_kit::test]
fn stop_on_a_hidden_reply_targets_the_verified_running_agent(cx: &mut TestAppContext) {
    let (_, hub, cx) = ship(cx);
    let verified = reply("aurora-lark", "r1", "ask1", 6);
    let mut unsigned = reply("aurora-lark", "r2", "ask1", 7);
    unsigned.account = None;
    inject(
        &hub,
        vec![
            Event::Capabilities {
                network: network_id(),
                enabled: vec![MESSAGE_TAGS.into()],
            },
            Event::Line(asked()),
            Event::Line(progress("accepted", 5)),
            Event::Line(verified),
            Event::Line(unsigned),
        ],
        cx,
    );
    receive(
        &hub,
        vec![Update::ReactionSupport {
            network: network_id(),
            supported: true,
        }],
        cx,
    );
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let [verified, unsigned] = ["r1", "r2"].map(|id| seq(&hub, id, cx));
    let stop = SharedString::from(format!("irc-thread-line:{verified}:stop"));
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(
            window
                .try_find(format!("irc-line:{verified}:row"))
                .is_none()
        );
        assert!(
            window
                .try_find(format!("irc-thread-line:{unsigned}:stop"))
                .is_none()
        );
        let button = window.find(stop.clone());
        assert_eq!(button.label(), Some("Stop aurora-lark"));
        let add = window.find(format!("irc-line:{verified}:add-reaction"));
        assert_eq!(button.bounds().center().y, add.bounds().center().y);
        assert!(button.bounds().left() >= add.bounds().right());
        window.click(stop.clone(), cx);
    });
    settle(cx);
    let sent = hub.read_with(cx, |hub, _| hub.sent()[before..].to_vec());
    assert!(matches!(sent.as_slice(),
        [Command::React { msgid, reaction, .. }] if msgid == "r1" && reaction == "🛑"));
}

#[gpui_kit::test]
fn a_settled_request_and_its_reply_keep_stop_disabled(cx: &mut TestAppContext) {
    let (_, hub, cx) = reacted(cx);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let reply = seq(&hub, "r1", cx);
    let stop = SharedString::from(format!("irc-thread-line:{reply}:stop"));
    let request = seq(&hub, "ask1", cx);
    let row = SharedString::from(format!("irc-line:{request}:row"));
    let toolbar_stop = SharedString::from(format!("irc-line:{request}:stop"));
    cx.update(|window, cx| window.hover(row, cx));
    settle(cx);
    let before = hub.read_with(cx, |hub, _| hub.sent().len());
    cx.update(|window, cx| {
        assert_eq!(window.find(stop.clone()).label(), Some("Stop aurora-lark"));
        assert_eq!(
            window.find(toolbar_stop.clone()).label(),
            Some("Stop aurora-lark")
        );
        window.click(toolbar_stop, cx);
        window.click(stop, cx);
    });
    assert_eq!(
        hub.read_with(cx, |hub, _| hub.sent().len()),
        before,
        "the settled reply still shows Stop but cannot send it"
    );
}

#[gpui_kit::test]
fn reaction_support_changes_keep_thread_reply_rows_in_place(cx: &mut TestAppContext) {
    let (_, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    receive(&hub, vec![reaction("r1", "👀", "mira")], cx);
    let replies = ["r1", "r2"].map(|id| seq(&hub, id, cx));
    let bounds = |window: &gpui_kit::Window| {
        replies.map(|seq| {
            let frame = window.find(format!("irc-thread-line:{seq}:reactions"));
            let add = window.find(format!("irc-line:{seq}:add-reaction"));
            (frame.bounds(), add.bounds())
        })
    };
    let expected = cx.update(|window, _| bounds(window));

    for supported in [true, false, true] {
        receive(
            &hub,
            vec![Update::ReactionSupport {
                network: network_id(),
                supported,
            }],
            cx,
        );
        cx.update(|window, _| {
            assert_eq!(bounds(window), expected);
            assert!(window.try_find("irc-reaction-notice").is_none());
        });
    }
}

#[gpui_kit::test]
fn a_thread_reaction_reports_a_failed_send_after_the_choice(cx: &mut TestAppContext) {
    let (_, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);
    let reply = seq(&hub, "r2", cx);
    cx.update(|window, cx| {
        window.click(format!("irc-line:{reply}:add-reaction"), cx);
    });
    cx.run_until_parked();
    cx.simulate_keystrokes("down enter");
    settle(cx);
    assert!(matches!(
        hub.read_with(cx, |hub, _| hub.sent().last().cloned()),
        Some(Command::React { msgid, .. }) if msgid == "r2"
    ));

    receive(
        &hub,
        vec![Update::ReactionRefused {
            buffer: channel(SHIP),
            msgid: "r2".into(),
            error: ReactionError::NotConnected,
        }],
        cx,
    );
    cx.update(|window, _| {
        assert_eq!(
            window.find("irc-reaction-notice").label(),
            Some("Reaction not sent: not connected.")
        );
    });
}
