//! The approval card keeps its answers in view, however long the request is.
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{Bounds, Pixels, ScrollDelta, TestAppContext, point, px, size};

use super::super::Pending;
use super::super::failure_view::tests::{settle, setup};
use super::PENDING_HEIGHT;

/// The longest request the approval card shows.
const LONGEST: usize = 16 * 1024;

fn assert_inside(inner: Bounds<Pixels>, outer: Bounds<Pixels>, id: &str) {
    assert!(
        inner.top() >= outer.top()
            && inner.bottom() <= outer.bottom()
            && inner.left() >= outer.left()
            && inner.right() <= outer.right(),
        "{id} {inner:?} is outside {outer:?}"
    );
}

#[gpui_kit::test]
fn deny_and_allow_stay_in_view_below_a_long_request(cx: &mut TestAppContext) {
    let (chat, cx) = setup(cx);
    cx.simulate_resize(size(px(800.), px(600.)));
    let requests = [
        ("lines", "one line of the request\n".repeat(LONGEST / 24)),
        ("one-word", "x".repeat(LONGEST)),
    ];
    for (id, summary) in requests {
        chat.update(cx, |chat, cx| {
            chat.tab_mut().pending = vec![Pending::Approval {
                id: id.into(),
                summary,
            }];
            cx.notify();
        });
        settle(cx);
        cx.update(|window, cx| {
            let card = window.find("chat-pending").bounds();
            assert_inside(card, window.find("agent-chat").bounds(), "chat-pending");
            for button in ["chat-deny", "chat-allow"] {
                assert!(window.find(button).visible(), "{button}: {id}");
                assert_inside(window.find(button).bounds(), card, button);
            }
            // The text wraps in the card, starts at its top and scrolls only
            // down.
            let view = format!("chat-approval-text-{id}");
            let text = format!("plain-menu-Name(\"chat-approval-{id}\")");
            let shown = window.find(view.clone()).bounds();
            let start = window.find(text.clone()).bounds();
            assert_eq!(shown.size.height, px(PENDING_HEIGHT), "{id}");
            assert!(start.size.height > shown.size.height, "{id}: {start:?}");
            assert_eq!(start.origin, shown.origin, "{id}");
            assert_eq!(start.right(), shown.right(), "{id}");
            window.scroll(view, ScrollDelta::Pixels(point(px(-100.), px(-100.))), cx);
            let moved = window.find(text).bounds().origin - start.origin;
            assert_eq!(moved, point(px(0.), px(-100.)), "{id}");
        });
    }
}
