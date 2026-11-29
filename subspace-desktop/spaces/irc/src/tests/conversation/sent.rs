use gpui_kit::test::TestQueryExt as _;
use subspace_client_irc::BufferKey;

use super::*;

#[gpui_kit::test]
fn sending_a_channel_message_reveals_its_echo(cx: &mut TestAppContext) {
    let room = channel("#subspace");
    let mut events = channel_events();
    events.extend(
        (3..75).map(|minute| Event::Line(message(&room, "bob", "An earlier message", minute))),
    );
    let (board, hub, cx) = open_channel(cx, events);
    let conversation = board.read_with(cx, |board, _| board.dock.open[&room].entity.clone());
    conversation.update(cx, |view, cx| assert!(view.reveal(0, cx)));
    let input = conversation.read_with(cx, |view, _| view.composer().clone());
    cx.update(|window, cx| window.render_frame(cx));
    input.update(cx, |_, cx| {
        cx.emit(ChatInputEvent::Submit("Latest outgoing message".into()))
    });
    cx.run_until_parked();
    let mut restored = message(&room, "subspace", "An older sent message", 75);
    restored.own = true;
    restored.sent_here = true;
    let incoming = message(&room, "bob", "An incoming message", 76);
    inject(
        &hub,
        vec![
            Event::Backfill {
                buffer: room.clone(),
                lines: vec![restored],
            },
            Event::Line(incoming),
        ],
        cx,
    );
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(window.try_find("irc-line:0:row").is_some());
    });
    let mut echo = message(&room, "subspace", "Latest outgoing message", 77);
    echo.own = true;
    echo.id = Some("receipt".into());
    inject(&hub, vec![Event::Line(echo.clone())], cx);
    cx.update(|window, cx| {
        window.render_frame(cx);
        assert!(
            window.try_find("irc-line:0:row").is_some(),
            "an unlabelled own arrival keeps the viewport"
        );
    });
    confirm_newer_send(&hub, &room, cx);
    conversation.update(cx, |view, cx| assert!(view.reveal(0, cx)));

    echo.sent_here = true;
    inject(&hub, vec![Event::Line(echo)], cx);
    assert_single_receipt(&hub, &room, cx);
    cx.update(|window, cx| {
        window.render_frame(cx);
        let latest = window.find_by_label("subspace: Latest outgoing message");
        let viewport = window.find("irc-transcript-viewport").bounds();
        assert!(latest.bounds().bottom() <= viewport.bottom());
        assert!(latest.bounds().top() >= viewport.top());
    });
}

fn assert_single_receipt(hub: &Entity<Hub>, room: &BufferKey, cx: &mut VisualTestContext) {
    hub.read_with(cx, |hub, _| {
        let held = hub.state.buffer(room).unwrap();
        assert_eq!(
            held.entries
                .iter()
                .filter(|entry| entry.line.id.as_deref() == Some("receipt"))
                .count(),
            1
        );
    });
}

fn confirm_newer_send(hub: &Entity<Hub>, room: &BufferKey, cx: &mut VisualTestContext) {
    let mut newer = message(room, "subspace", "A later send", 78);
    newer.own = true;
    newer.sent_here = true;
    inject(hub, vec![Event::Line(newer)], cx);
}
