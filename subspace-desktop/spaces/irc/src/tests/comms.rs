use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Role, TestAppContext};
use subspace_client_irc::{Command, ConnectionStatus, Event};

use super::{inject, mount, settings};
use crate::fixtures::{channel, message};

mod history;
mod preview;
mod requests;

#[gpui_kit::test]
fn inactive_comms_is_a_side_tree_item_and_tab_stop_with_top_selected(cx: &mut TestAppContext) {
    let (board, _, cx) = mount(cx, settings());
    cx.update(|window, cx| {
        subspace_framework::dashboard::workspace::navigator_position::set_top(true, cx);
        board.update(cx, |_, cx| cx.notify());
        window.render_frame(cx);
        let row = window.find("irc-comms-nav");
        assert_eq!(row.role(), Some(Role::TreeItem));
        assert_eq!(row.selected(), Some(false));
        let reached = (0..12).any(|_| {
            window.focus_next(cx);
            window.render_frame(cx);
            window.find("irc-comms-nav").focused() == Some(true)
        });
        assert!(reached, "Tab reaches the inactive side row");
    });
}

#[gpui_kit::test]
fn selecting_comms_opens_a_thread_without_reading_the_channel(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut root = message(&room, "subspace", "Check the build", 1);
    root.id = Some("request".into());
    root.own = true;
    let mut first = message(&room, "captain", "@subspace The build passed", 2);
    first.id = Some("first".into());
    first.reply_to = Some("request".into());
    first.highlight = true;
    let mut second = message(&room, "crew", "The report is on the PR", 3);
    second.id = Some("second".into());
    second.reply_to = Some("first".into());
    inject(
        &hub,
        vec![
            Event::Joined {
                buffer: room.clone(),
            },
            Event::Line(root),
            Event::Line(first),
            Event::Line(second),
        ],
        cx,
    );
    cx.run_until_parked();
    hub.read_with(cx, |hub, _| {
        assert_eq!(hub.comms.unread(), (2, true));
        assert_eq!(hub.comms.summaries().len(), 1);
        assert_eq!(hub.state.buffer(&room).unwrap().unread, 2);
    });
    cx.update(|window, cx| window.click("irc-comms-nav", cx));
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find("irc-comms-pane").visible());
        window.click(format!("irc-comms:{}:request", room.network.0), cx);
    });
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find("irc-comms-pane").visible());
        assert!(window.find("irc-thread").visible());
    });
    hub.read_with(cx, |hub, _| {
        assert_eq!(hub.comms.unread(), (0, false));
        assert_eq!(hub.state.buffer(&room).unwrap().unread, 2);
    });
}

#[gpui_kit::test]
fn a_thread_link_joins_an_unopened_channel_and_keeps_comms_open(cx: &mut TestAppContext) {
    let (board, hub, cx) = mount(cx, settings());
    let destination = channel("#example-command");
    inject(
        &hub,
        vec![Event::Status {
            network: destination.network.clone(),
            status: ConnectionStatus::Connected {
                nick: "subspace".into(),
            },
        }],
        cx,
    );
    cx.update(|window, cx| window.click("irc-comms-nav", cx));
    cx.run_until_parked();
    board.update_in(cx, |board, window, cx| {
        crate::reveal::open_thread(
            board,
            (&destination.network, "#example-command"),
            "decision",
            window,
            cx,
        );
    });
    hub.read_with(cx, |hub, _| {
        assert!(hub.sent().iter().any(|command| matches!(
            command, Command::Join { channel, .. } if channel == "#example-command"
        )));
        assert!(!requested_history(hub.sent(), &destination));
    });
    inject(
        &hub,
        vec![Event::Joined {
            buffer: destination.clone(),
        }],
        cx,
    );
    hub.read_with(cx, |hub, _| {
        assert!(requested_history(hub.sent(), &destination));
    });
    let mut linked = message(&destination, "admiral", "Decision recorded", 4);
    linked.id = Some("decision".into());
    inject(
        &hub,
        vec![Event::Around {
            buffer: destination.clone(),
            lines: vec![linked],
        }],
        cx,
    );
    board.read_with(cx, |board, _| {
        assert!(board.comms.active);
        assert_eq!(board.threads.chosen(&destination), Some("decision"));
    });
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.find("irc-thread").visible());
    });
}

#[gpui_kit::test]
fn removing_the_network_clears_comms_without_waiting_for_irc(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut mention = message(&room, "captain", "@subspace See this", 1);
    mention.id = Some("mention".into());
    mention.highlight = true;
    inject(&hub, vec![Event::Line(mention)], cx);
    hub.read_with(cx, |hub, _| assert_eq!(hub.comms.unread(), (1, true)));

    hub.update(cx, |hub, cx| hub.follow(Default::default(), cx));
    hub.read_with(cx, |hub, _| {
        assert!(hub.comms.summaries().is_empty());
        assert_eq!(hub.comms.unread(), (0, false));
    });
}

#[gpui_kit::test]
fn a_cached_link_waits_for_channel_membership_before_opening(cx: &mut TestAppContext) {
    let (board, hub, cx) = mount(cx, settings());
    let room = channel("#example-cached");
    let mut root = message(&room, "captain", "Cached request", 1);
    root.id = Some("cached".into());
    hub.update(cx, |hub, _| hub.state.restore(&room, vec![root]));
    inject(
        &hub,
        vec![Event::Status {
            network: room.network.clone(),
            status: ConnectionStatus::Connected {
                nick: "subspace".into(),
            },
        }],
        cx,
    );
    board.update_in(cx, |board, window, cx| {
        crate::reveal::open_thread(
            board,
            (&room.network, "#example-cached"),
            "cached",
            window,
            cx,
        );
    });
    cx.run_until_parked();
    board.read_with(cx, |board, _| {
        assert!(board.threads.chosen(&room).is_none())
    });
    hub.read_with(cx, |hub, _| {
        assert!(hub.sent().iter().any(|command| matches!(
            command, Command::Join { channel, .. } if channel == "#example-cached"
        )));
    });

    inject(
        &hub,
        vec![Event::Joined {
            buffer: room.clone(),
        }],
        cx,
    );
    board.read_with(cx, |board, _| {
        assert_eq!(board.threads.chosen(&room), Some("cached"))
    });
}

#[gpui_kit::test]
fn reading_a_channel_preserves_an_offscreen_threads_unread_reply_in_comms(cx: &mut TestAppContext) {
    let (board, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut root = message(&room, "mira", "Earlier discussion", 1);
    root.id = Some("earlier".into());
    root.own = true;
    inject(
        &hub,
        vec![
            Event::Joined {
                buffer: room.clone(),
            },
            Event::Line(root),
        ],
        cx,
    );
    board.update(cx, |board, cx| crate::view::reveal(board, &room, cx));
    cx.run_until_parked();
    let mut reply = message(&room, "captain", "New information", 2);
    reply.id = Some("new".into());
    reply.reply_to = Some("earlier".into());
    inject(&hub, vec![Event::Line(reply)], cx);
    hub.read_with(cx, |hub, _| {
        assert_eq!(hub.state.buffer(&room).unwrap().unread, 0);
        assert_eq!(hub.comms.unread(), (1, false));
        assert_eq!(hub.comms.summaries()[0].key.root, "earlier");
    });
}

#[gpui_kit::test]
fn comms_only_includes_mentions_and_replies_after_participating(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut root = message(&room, "mira", "Planning", 1);
    root.id = Some("plan".into());
    let mut other_reply = message(&room, "crew", "An ordinary reply", 2);
    other_reply.id = Some("other".into());
    other_reply.reply_to = root.id.clone();
    inject(&hub, vec![Event::Line(root), Event::Line(other_reply)], cx);
    hub.read_with(cx, |hub, _| {
        assert_eq!(hub.comms.unread(), (0, false));
        assert!(hub.comms.summaries().is_empty());
    });

    let mut mention = message(&room, "crew", "@subspace can you check?", 3);
    mention.id = Some("mention".into());
    mention.reply_to = Some("plan".into());
    mention.highlight = true;
    inject(&hub, vec![Event::Line(mention)], cx);
    hub.read_with(cx, |hub, _| assert_eq!(hub.comms.unread(), (1, true)));

    let mut own = message(&room, "subspace", "I will check", 4);
    own.id = Some("own".into());
    own.reply_to = Some("mention".into());
    own.own = true;
    let mut followup = message(&room, "mira", "The logs are ready", 5);
    followup.id = Some("followup".into());
    followup.reply_to = Some("own".into());
    inject(&hub, vec![Event::Line(own), Event::Line(followup)], cx);
    hub.read_with(cx, |hub, _| {
        assert_eq!(hub.comms.unread(), (2, true));
        let rows = hub.comms.summaries();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].key.root, "plan");
        assert!(rows[0].mentions && rows[0].replies);
    });
}

#[gpui_kit::test]
fn comms_remembers_threads_you_posted_in_after_old_lines_are_evicted(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut root = message(&room, "subspace", "Plan", 1);
    root.id = Some("old-plan".into());
    root.own = true;
    inject(&hub, vec![Event::Line(root)], cx);
    let filler = (2..=2100)
        .map(|time| Event::Line(message(&room, "crew", "Elsewhere", time)))
        .collect();
    inject(&hub, filler, cx);
    hub.read_with(cx, |hub, _| {
        let buffer = hub.state.buffer(&room).unwrap();
        assert!(
            !buffer
                .entries
                .iter()
                .any(|entry| entry.line.id.as_deref() == Some("old-plan"))
        );
    });

    let mut reply = message(&room, "mira", "Returning to the plan", 2101);
    reply.id = Some("new-reply".into());
    reply.reply_to = Some("old-plan".into());
    inject(&hub, vec![Event::Line(reply)], cx);
    hub.read_with(cx, |hub, _| assert_eq!(hub.comms.unread(), (1, false)));
}

fn requested_history(commands: &[Command], destination: &subspace_client_irc::BufferKey) -> bool {
    commands.iter().any(|command| {
        matches!(
            command, Command::LoadAround { buffer, id: Some(id), .. }
                if buffer == destination && id == "decision"
        )
    })
}
