//! The message row previews threads, with an explicit reply pin.

use gpui_kit::test::{ClickOptions, TestWindowExt as _};
use gpui_kit::{MouseButton, SharedString, TestAppContext, point, px};
use subspace_client_irc::Event;

use super::{
    MESSAGE_TAGS, SHIP, channel, finished, front, inject, message, reply_input, seq, settle,
    thread_tab,
};

#[gpui_kit::test]
fn a_row_previews_its_thread_and_reply_from_the_gutter_pins_it(cx: &mut TestAppContext) {
    let (board, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    let room = channel(SHIP);
    let mut another = message(&room, "mira", "A separate topic", 49);
    another.id = Some("another".to_owned());
    inject(&hub, vec![Event::Line(another)], cx);
    settle(cx);
    thread_tab(&board, cx);
    let (ask, other) = (seq(&hub, "ask1", cx), seq(&hub, "another", cx));
    let text = format!("rich-menu-Name(\"irc-line:{ask}:text\")");
    let ask = SharedString::from(format!("irc-line:{ask}:row"));
    let other = SharedString::from(format!("irc-line:{other}:row"));
    let gutter = || ClickOptions::new().with_offset(point(px(13.), px(12.)));
    cx.update(|window, cx| window.click_at(text, point(px(13.), px(9.)), cx));
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.threads.chosen(&room), Some("ask1"))
    });
    cx.update(|window, cx| window.click_with_options(other.clone(), gutter(), cx));
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.threads.chosen(&room), Some("another"))
    });
    cx.update(|window, cx| {
        window.click_with_options(ask, gutter().with_button(MouseButton::Right), cx)
    });
    settle(cx);
    cx.update(|window, cx| {
        let mut menu = window.within("popup-menu");
        assert_eq!(menu.find(0usize).label(), Some("Reply in thread"));
        menu.click(0usize, cx);
    });
    settle(cx);
    cx.simulate_input("Pinned reply draft");
    let conversation = front(&board, cx);
    reply_input(&conversation, "ask1", cx).read_with(cx, |input, cx| {
        assert_eq!(input.text(cx), "Pinned reply draft");
    });
    cx.update(|window, cx| window.click_with_options(other.clone(), gutter(), cx));
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.threads.chosen(&room), Some("ask1"));
        assert!(board.threads.is_pinned(&room));
    });
    cx.update(|window, cx| window.click("irc-thread-follow", cx));
    settle(cx);
    cx.update(|window, cx| window.click_with_options(other, gutter(), cx));
    settle(cx);
    board.read_with(cx, |board, _| {
        assert_eq!(board.threads.chosen(&room), Some("another"))
    });
}

#[gpui_kit::test]
fn each_pane_keeps_its_drag_when_the_pointer_crosses_into_the_other(cx: &mut TestAppContext) {
    use gpui_kit::Modifiers;
    use gpui_kit::base::TextSelection;

    let (_, hub, cx) = finished(cx, &[MESSAGE_TAGS]);
    let mut another = message(&channel(SHIP), "mira", "Transcript only text", 49);
    another.id = Some("another".to_owned());
    inject(&hub, vec![Event::Line(another)], cx);
    settle(cx);
    cx.update(|window, cx| window.click("irc-status:ask1", cx));
    settle(cx);

    let main = seq(&hub, "another", cx);
    let root = seq(&hub, "ask1", cx);
    let reply = seq(&hub, "r2", cx);
    let body = |seq| format!("rich-menu-Name(\"irc-line:{seq}:text\")");
    let (main, root, reply) = cx.update(|window, _| {
        (
            window.find(body(main)).bounds(),
            window.within("irc-thread").find(body(root)).bounds(),
            window.within("irc-thread").find(body(reply)).bounds(),
        )
    });
    let drag = |from, to, cx: &mut gpui_kit::VisualTestContext| {
        cx.simulate_mouse_down(from, MouseButton::Left, Modifiers::default());
        cx.simulate_mouse_move(to, Some(MouseButton::Left), Modifiers::default());
        cx.simulate_mouse_up(to, MouseButton::Left, Modifiers::default());
        cx.update(TextSelection::selected_text)
    };
    let transcript = drag(
        point(main.right() - px(20.), main.center().y),
        point(root.center().x, root.top() + px(8.)),
        cx,
    );
    assert!(
        transcript.contains("Transcript only text"),
        "{transcript:?}"
    );
    assert!(!transcript.contains("Reply r"), "{transcript:?}");

    let thread = drag(
        point(root.left() + px(1.), root.top() + px(8.)),
        point(main.right() - px(2.), reply.bottom() + px(8.)),
        cx,
    );
    assert!(thread.contains("Reply r1."), "{thread:?}");
    assert!(thread.contains("Reply r2."), "{thread:?}");
    assert!(!thread.contains("Transcript only text"), "{thread:?}");

    let from_gap = drag(
        point(root.left() + px(1.), root.top() - px(3.)),
        point(reply.right() - px(3.), reply.bottom() + px(3.)),
        cx,
    );
    assert!(from_gap.contains("Reply r2."), "{from_gap:?}");
    assert!(!from_gap.contains("Transcript only text"), "{from_gap:?}");
}
