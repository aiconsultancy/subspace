//! Keyboard focus in the scrolling body of the Thread inspector.
use super::{channel, inject, message, open_reply, settle};
use gpui_kit::test::TestWindowExt as _;
use gpui_kit::{ScrollHandle, TestAppContext, VisualTestContext};

fn check_visible(index: usize, scroll: &ScrollHandle, cx: &mut VisualTestContext) {
    let link = cx.update(|window, _| {
        let mut links = gpui_kit::base::test_support::snapshots(window)
            .into_iter()
            .filter(|node| node.label() == Some("TST-18"))
            .map(|node| node.bounds())
            .collect::<Vec<_>>();

        assert_eq!(links.len(), 2);
        // The snapshot registry is unordered. Match the replies in reading order.
        links.sort_unstable_by_key(|bounds| (bounds.origin.y, bounds.origin.x));
        links[index]
    });
    let viewport = scroll.bounds();
    assert!(
        link.top() >= viewport.top() && link.bottom() <= viewport.bottom(),
        "link {link:?} outside {viewport:?}"
    );
}

/// Each intervening reply also has a keyboard stop.
fn move_to_link(cx: &mut VisualTestContext, step: fn(&mut gpui_kit::Window, &mut gpui_kit::App)) {
    for _ in 0..=30 {
        cx.update(step);
        cx.run_until_parked();
        cx.update(|window, cx| window.render_frame(cx));
        cx.run_until_parked();
        if super::present(cx, "irc-issue-hover-card") {
            return;
        }
    }
    panic!("did not reach the other issue link");
}

#[gpui_kit::test]
fn repeated_links_scroll_into_view_in_both_directions(cx: &mut TestAppContext) {
    let (board, hub, _tracker, cx) = super::super::open_board(cx, true, "Earlier");
    let room = channel("#aurora-lark");
    open_reply(&board, &hub, "See TST-18", cx);
    let replies = (6..=35).map(|minute| {
        let text = if minute == 35 {
            "See TST-18"
        } else {
            "Still checking"
        };
        let mut reply = message(&room, "lee", text, minute);
        reply.id = Some(format!("reply-{minute}"));
        reply.reply_to = Some("request".into());
        subspace_client_irc::Event::Line(reply)
    });
    inject(&hub, replies.collect(), cx);
    settle(cx);
    let scroll = board.read_with(cx, |board, _| board.threads.scroll(&room).unwrap().clone());
    scroll.scroll_to_bottom();
    settle(cx);
    let bottom = scroll.offset().y;
    assert!(bottom < -scroll.bounds().size.height);
    cx.simulate_keystrokes("shift-tab");
    settle(cx);
    assert!(super::present(cx, "irc-issue-hover-card"));
    let initial = cx.update(|window, cx| window.focused(cx).unwrap());
    check_visible(0, &scroll, cx);
    let first = scroll.offset().y;
    assert!(first > bottom);
    scroll.scroll_to_bottom();
    settle(cx);
    assert_eq!(scroll.offset().y, bottom, "manual scroll must stick");
    scroll.set_offset(gpui_kit::point(gpui_kit::px(0.), first));
    settle(cx);
    move_to_link(cx, gpui_kit::Window::focus_next);
    cx.update(|window, _| assert!(!initial.is_focused(window)));
    check_visible(1, &scroll, cx);
    assert!(scroll.offset().y < first);
    move_to_link(cx, gpui_kit::Window::focus_prev);
    cx.update(|window, _| assert!(initial.is_focused(window)));
    check_visible(0, &scroll, cx);
    assert!(scroll.offset().y > bottom);
}

#[gpui_kit::test]
fn shift_tab_leaves_the_reply_editor_without_links(cx: &mut TestAppContext) {
    let (board, hub, _tracker, cx) = super::super::open_board(cx, true, "Earlier");
    open_reply(&board, &hub, "No references here", cx);
    let editor = cx.update(|window, cx| window.focused(cx).unwrap());
    cx.simulate_keystrokes("shift-tab");
    settle(cx);
    cx.update(|window, cx| {
        assert!(!editor.is_focused(window));
        assert!(window.focused(cx).is_some());
    });
}
