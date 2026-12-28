//! The approval card keeps its answers in view, however long the request is
//! and however short the pane.
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{
    Bounds, Entity, Pixels, ScrollDelta, TestAppContext, VisualTestContext, point, px, size,
};

use super::super::failure_view::tests::{settle, setup};
use super::super::{ChatPanel, Pending};
use super::{PENDING_HEIGHT, PENDING_MIN_TEXT};

/// The longest request the approval card shows.
const LONGEST: usize = 16 * 1024;
const TALL_PANE: f32 = 600.;
/// The chat pane above the tallest terminal in the default 800 px window: the
/// bars take 70 px and the terminal 60% of the rest.
const SHORT_PANE: f32 = 290.;
/// The same in a window 600 px high, too short for all parts of the card.
const TINY_PANE: f32 = 210.;

fn assert_inside(inner: Bounds<Pixels>, outer: Bounds<Pixels>, id: &str) {
    assert!(
        inner.top() >= outer.top()
            && inner.bottom() <= outer.bottom()
            && inner.left() >= outer.left()
            && inner.right() <= outer.right(),
        "{id} {inner:?} is outside {outer:?}"
    );
}

/// Shows `pending` in a pane of `height`, with the card and the input below
/// it inside the pane, and returns the card's bounds.
fn show(
    chat: &Entity<ChatPanel>,
    height: f32,
    pending: Pending,
    cx: &mut VisualTestContext,
) -> Bounds<Pixels> {
    let (Pending::Approval { id, .. } | Pending::Question { id, .. }) = &pending;
    let card_id = format!("chat-pending-{id}");
    cx.simulate_resize(size(px(800.), px(height)));
    chat.update(cx, |chat, cx| {
        chat.tab_mut().pending = vec![pending];
        cx.notify();
    });
    settle(cx);
    cx.update(|window, _| {
        let pane = window.find("agent-chat").bounds();
        let card = window.find(card_id.clone()).bounds();
        let input = window.find("chat-composer-toolbar").bounds();
        assert_inside(card, pane, &card_id);
        assert_inside(input, pane, "chat-composer-toolbar");
        assert!(card.bottom() <= input.top(), "{card:?} covers {input:?}");
        card
    })
}

fn approval(id: &str, summary: &str) -> Pending {
    Pending::Approval {
        id: id.into(),
        summary: summary.into(),
    }
}

#[gpui_kit::test]
fn deny_and_allow_stay_in_view_below_a_long_request(cx: &mut TestAppContext) {
    let (chat, cx) = setup(cx);
    let requests = [
        ("lines", "one line of the request\n".repeat(LONGEST / 24)),
        ("one-word", "x".repeat(LONGEST)),
    ];
    for height in [TALL_PANE, SHORT_PANE] {
        for (id, summary) in &requests {
            let card = show(&chat, height, approval(id, summary), cx);
            cx.update(|window, cx| {
                for button in ["chat-deny", "chat-allow"] {
                    assert!(window.find(button).visible(), "{button}: {id}");
                    assert_inside(window.find(button).bounds(), card, button);
                }
                // The text wraps in the card, starts at its top and scrolls
                // only down.
                let view = format!("chat-approval-text-{id}");
                let text = format!("plain-menu-Name(\"chat-approval-{id}\")");
                let shown = window.find(view.clone()).bounds();
                let start = window.find(text.clone()).bounds();
                let full = shown.size.height == px(PENDING_HEIGHT);
                assert_eq!(full, height == TALL_PANE, "{id}: {shown:?}");
                assert!(shown.size.height > px(2. * PENDING_MIN_TEXT), "{shown:?}");
                assert!(start.size.height > shown.size.height, "{id}: {start:?}");
                assert_eq!(start.origin, shown.origin, "{id}");
                assert_eq!(start.right(), shown.right(), "{id}");
                window.scroll(view, ScrollDelta::Pixels(point(px(-100.), px(-100.))), cx);
                let moved = window.find(text).bounds().origin - start.origin;
                assert_eq!(moved, point(px(0.), px(-100.)), "{id}");
            });
        }
    }
}

#[gpui_kit::test]
fn a_tiny_pane_keeps_a_line_of_the_request_and_scrolls_to_allow(cx: &mut TestAppContext) {
    let (chat, cx) = setup(cx);
    let summary = "one line of the request\n".repeat(20);
    let card = show(&chat, TINY_PANE, approval("lines", &summary), cx);
    cx.update(|window, cx| {
        let shown = window.find("chat-approval-text-lines").bounds();
        assert_eq!(shown.size.height, px(PENDING_MIN_TEXT));
        let down = ScrollDelta::Pixels(point(px(0.), px(-100.)));
        window.scroll("chat-pending-lines", down, cx);
        assert_inside(window.find("chat-allow").bounds(), card, "chat-allow");
    });
}

#[gpui_kit::test]
fn the_next_request_opens_at_its_top_after_the_card_was_scrolled(cx: &mut TestAppContext) {
    let (chat, cx) = setup(cx);
    let summary = "one line of the request\n".repeat(20);
    let card = show(&chat, TINY_PANE, approval("first", &summary), cx);
    chat.update(cx, |chat, _| {
        let next = approval("second", &summary);
        chat.tab_mut().pending.push(next);
    });
    let start = cx.update(|window, cx| {
        let start = window.find("chat-approval-text-first").bounds();
        let down = ScrollDelta::Pixels(point(px(0.), px(-100.)));
        window.scroll("chat-pending-first", down, cx);
        assert_inside(window.find("chat-allow").bounds(), card, "chat-allow");
        start
    });
    chat.update(cx, |chat, cx| {
        chat.tab_mut().pending.remove(0);
        cx.notify();
    });
    settle(cx);
    cx.update(|window, _| {
        let next = window.find("chat-approval-text-second").bounds();
        let text = window.find("plain-menu-Name(\"chat-approval-second\")");
        assert_eq!(next, start, "the card is still scrolled");
        assert_eq!(text.bounds().origin, next.origin);
    });
}

#[gpui_kit::test]
fn a_question_leaves_the_input_in_view_in_a_short_pane(cx: &mut TestAppContext) {
    let (chat, cx) = setup(cx);
    let question = Pending::Question {
        id: "question".into(),
        text: "one line of the question\n".repeat(20),
        choices: vec!["Yes".into(), "No".into()],
    };
    let tall = show(&chat, TALL_PANE, question.clone(), cx);
    assert_eq!(tall.size.height, px(PENDING_HEIGHT));
    let short = show(&chat, SHORT_PANE, question, cx);
    assert!(short.size.height < tall.size.height, "{short:?}");
}
