//! Comms and inline thread hover interactions.

use std::time::Duration;

use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Role, ScrollDelta, TestAppContext, point, px};
use subspace_client_irc::Event;

use crate::fixtures::{channel, message};
use crate::tests::{inject, mount, settings, tooltip_text};

#[gpui_kit::test]
fn comms_preview_keeps_the_latest_replies_formatting_and_scrolls(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut root = message(&room, "subspace", "Check the build", 1);
    root.id = Some("request".into());
    root.own = true;
    let mut reply = message(
        &room,
        "captain",
        &format!(
            "**Build passed**\n\n- Review `summary.log`\n{}\n- Final result",
            "- Inspect the report.\n".repeat(36)
        ),
        2,
    );
    reply.id = Some("reply".into());
    reply.reply_to = Some("request".into());
    inject(&hub, vec![Event::Line(root), Event::Line(reply)], cx);
    let preview = format!("irc-comms:{}:request:preview", room.network.0);
    cx.update(|window, cx| {
        window.click("irc-comms-nav", cx);
        window.hover(preview, cx);
    });
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
    const PREVIEW: &str = "irc-comms-rich-preview";
    let text = tooltip_text(PREVIEW, cx);
    assert!(text.contains("Build passed"), "{text}");
    assert!(text.contains("summary.log"), "{text}");
    assert!(!text.contains("**Build passed**"), "{text}");
    assert!(!text.contains("Final result"), "{text}");
    cx.update(|window, cx| {
        window.scroll(PREVIEW, ScrollDelta::Pixels(point(px(0.), px(-3000.))), cx)
    });
    let text = tooltip_text(PREVIEW, cx);
    assert!(text.contains("Final result"), "{text}");
}

#[gpui_kit::test]
fn comms_columns_stay_aligned_after_opening_a_notification(cx: &mut TestAppContext) {
    let (_, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    for (root, time) in [("older", 1), ("newer", 2)] {
        let mut mention = message(&room, "captain", "@subspace Review the build", time);
        mention.id = Some(root.into());
        mention.highlight = true;
        inject(&hub, vec![Event::Line(mention)], cx);
    }
    let older = format!("irc-comms:{}:older:preview", room.network.0);
    let newer = format!("irc-comms:{}:newer:preview", room.network.0);
    cx.update(|window, cx| {
        window.click("irc-comms-nav", cx);
        window.click(format!("irc-comms:{}:newer", room.network.0), cx);
        window.render_frame(cx);
        for column in ["irc-comms-time", "irc-comms-count"] {
            assert_eq!(
                window.within(older.clone()).find(column).bounds().left(),
                window.within(newer.clone()).find(column).bounds().left(),
                "{column}"
            );
        }
    });
    hub.read_with(cx, |hub, _| assert_eq!(hub.comms.unread(), (1, true)));
}

#[gpui_kit::test]
fn an_inline_thread_link_shows_the_held_title_and_rich_preview(cx: &mut TestAppContext) {
    let (board, hub, cx) = mount(cx, settings());
    let room = channel("#example-ship");
    let mut root = message(&room, "mira", "**Read the release checklist**", 1);
    root.id = Some("request".into());
    let mut link = message(
        &room,
        "captain",
        "See subspace-irc:thread/%23example-ship/request.",
        2,
    );
    link.id = Some("link".into());
    inject(
        &hub,
        vec![
            Event::Joined {
                buffer: room.clone(),
            },
            Event::Line(root),
            Event::Line(link),
        ],
        cx,
    );
    board.update(cx, |board, cx| crate::view::reveal(board, &room, cx));
    cx.run_until_parked();
    cx.update(|window, cx| {
        window.render_frame(cx);
        let snapshots = gpui_kit::base::test_support::texts(window);
        assert!(
            snapshots
                .iter()
                .any(|text| text.text().contains("Read the release checklist"))
        );
        assert!(
            !snapshots
                .iter()
                .any(|text| text.text().contains("subspace-irc:thread"))
        );
        let link = gpui_kit::base::test_support::snapshots(window)
            .into_iter()
            .find(|node| {
                node.role() == Some(Role::Link)
                    && node.label() == Some("Read the release checklist")
            })
            .expect("the inline thread link has its friendly accessible name");
        window.hover(link.path().last().unwrap().clone(), cx);
    });
    cx.executor().advance_clock(Duration::from_secs(1));
    cx.run_until_parked();
    cx.update(|window, cx| window.render_frame(cx));
    let text = tooltip_text("irc-comms-rich-preview", cx);
    assert!(text.contains("Read the release checklist"), "{text}");
}
